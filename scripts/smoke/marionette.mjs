/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// A minimal Marionette client for the release smoke (scripts/smoke/harness.mjs). Marionette frames are
// `<byte length>:<JSON>`; a command is [0, id, name, params] and its reply [1, id, error, result]. The server
// opens with one frame of its own ({applicationType, marionetteProtocol}).

import net from "node:net";
import { SMOKE } from "./config.mjs";

/** Splits a buffer into complete frames. Returns the parsed frames and the bytes of an unfinished one. */
export function takeFrames(buffer) {
  const frames = [];
  let rest = buffer;
  for (;;) {
    const colon = rest.indexOf(0x3a);
    if (colon < 0) break;
    const lengthText = rest.subarray(0, colon).toString("ascii");
    if (!/^[0-9]+$/.test(lengthText)) throw new Error(`marionette: bad frame length "${lengthText.slice(0, 20)}"`);
    const length = Number(lengthText);
    if (rest.length < colon + 1 + length) break;
    frames.push(JSON.parse(rest.subarray(colon + 1, colon + 1 + length).toString("utf8")));
    rest = rest.subarray(colon + 1 + length);
  }
  return { frames, rest };
}

/** One frame for a command: the JSON's UTF-8 byte length, a colon, the JSON. */
export function frameCommand(id, name, params) {
  const body = Buffer.from(JSON.stringify([0, id, name, params]), "utf8");
  return Buffer.concat([Buffer.from(`${body.length}:`, "ascii"), body]);
}

export class Marionette {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.hello = null;
    this.closed = null;
    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("close", () => this.fail(new Error("marionette: connection closed")));
    socket.on("error", (e) => this.fail(e));
  }

  /** Connects to 127.0.0.1:port, retrying until Thunderbird listens or timeoutMs passes. */
  static async connect(port, timeoutMs, retryMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const socket = await new Promise((resolve, reject) => {
          const s = net.connect({ host: "127.0.0.1", port }, () => resolve(s));
          s.once("error", reject);
        });
        const client = new Marionette(socket);
        await client.waitHello(Math.max(1, deadline - Date.now()));
        return client;
      } catch (e) {
        if (Date.now() >= deadline) throw new Error(`marionette: no answer on port ${port}: ${e.message}`);
        await new Promise((r) => setTimeout(r, retryMs));
      }
    }
  }

  waitHello(timeoutMs) {
    if (this.hello) return Promise.resolve(this.hello);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("marionette: no hello")), timeoutMs);
      this.onHello = (h) => { clearTimeout(timer); resolve(h); };
      this.onHelloError = (e) => { clearTimeout(timer); reject(e); };
    });
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    let parsed;
    try {
      parsed = takeFrames(this.buffer);
    } catch (e) {
      this.fail(e);
      return;
    }
    this.buffer = parsed.rest;
    for (const frame of parsed.frames) {
      if (!Array.isArray(frame)) {
        this.hello = frame;
        if (this.onHello) this.onHello(frame);
        continue;
      }
      const [, id, error, result] = frame;
      const waiter = this.pending.get(id);
      if (!waiter) continue;
      this.pending.delete(id);
      if (error) waiter.reject(new Error(`marionette: ${error.error}: ${error.message}`));
      else waiter.resolve(result);
    }
  }

  fail(e) {
    if (this.closed) return;
    this.closed = e;
    if (this.onHelloError) this.onHelloError(e);
    for (const waiter of this.pending.values()) waiter.reject(e);
    this.pending.clear();
  }

  send(name, params = {}) {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(frameCommand(id, name, params));
    });
  }

  /** Runs `script` (a function body; `arguments` holds args, its return value is the result) in chrome context. */
  async chrome(script, args = [], timeoutMs = SMOKE.scriptTimeoutMs) {
    // The script limit is a session timeout (WebDriver:SetTimeouts); ExecuteAsyncScript has no per-call limit.
    if (this.scriptTimeoutMs !== timeoutMs) {
      await this.send("WebDriver:SetTimeouts", { script: timeoutMs });
      this.scriptTimeoutMs = timeoutMs;
    }
    const result = await this.send("WebDriver:ExecuteAsyncScript", {
      // The arrow function sees the outer `arguments` (args, then Marionette's callback last), so a script reads its
      // args as \`const [x, y] = arguments;\`; it takes no parameters of its own, so no name can collide.
      script: `const done = arguments[arguments.length - 1];
        (async () => { ${script} })()
          .then((v) => done({ ok: true, value: v }), (e) => done({ ok: false, error: String(e && e.stack || e) }));`,
      args,
    });
    const out = result && Object.prototype.hasOwnProperty.call(result, "value") ? result.value : result;
    if (!out || !out.ok) throw new Error(`chrome script failed: ${out ? out.error : "no result"}`);
    return out.value;
  }

  /** The chrome window handles (in chrome context Marionette lists top-level chrome windows). */
  async windowHandles() {
    const r = await this.send("WebDriver:GetWindowHandles");
    return Array.isArray(r) ? r : r.value;
  }

  /** Attaches to `handle`, or to the first live chrome window: a closed window leaves Marionette with no context. */
  async useWindow(handle) {
    const target = handle || (await this.windowHandles())[0];
    await this.send("WebDriver:SwitchToWindow", { handle: target, focus: false });
    return target;
  }

  async startChromeSession() {
    await this.send("WebDriver:NewSession", { capabilities: { alwaysMatch: { "moz:accessibilityChecks": false } } });
    await this.send("Marionette:SetContext", { value: "chrome" });
  }

  async quit() {
    try {
      await this.send("Marionette:Quit", { flags: ["eForceQuit"] });
    } catch {
      // The connection closes as Thunderbird exits.
    }
    this.socket.destroy();
  }
}
