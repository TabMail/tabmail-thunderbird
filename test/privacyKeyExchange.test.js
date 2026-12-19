/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyKeyExchange.test.js - the TabMail account's privacy key (agent/modules/privacyKey.js): made once by the
// background, read by every request, and shared over Device Sync so every device of the account converges on the oldest
// key with a bounded exchange. Unit cases on the module, then simulated devices on a relay (support/bulletDevices.js)
// running the real deviceSync.js.

import { readFileSync } from "node:fs";
import { parse } from "acorn";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "../agent/modules/privacyFilter/keyedId.js";
import { BulletDevice, BulletRelay, DeviceStore, SIGNED_IN } from "./support/bulletDevices.js";

vi.mock("../agent/modules/supabaseAuth.js", () => ({
  getSession: vi.fn(async () => globalThis.__session ?? null),
  accountOf: (session) => session.account ?? null,
}));

const keyModule = await import("../agent/modules/privacyKey.js");
const { ensurePrivacyKey, keyWins, privacyKey, privacyKeyMessage, readKeyRecord, receivePrivacyKey, PRIVACY_KEYS } = keyModule;

/** A 32-byte key whose every byte is `fill`, in standard base64. */
const keyOf = (fill) => btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)));
const bytesOf = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
/** Of two keys, the one whose SHA-256 is smaller, compared byte by byte. */
function smallerHash(a, b) {
  const left = sha256(bytesOf(a)), right = sha256(bytesOf(b));
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] < right[i] ? a : b;
  return a;
}

describe("the key module", () => {
  let values;
  beforeEach(() => {
    values = {};
    globalThis.__session = { account: "acct-a" };
    globalThis.browser = {
      storage: {
        local: {
          get: vi.fn(async (name) => (Object.hasOwn(values, name) ? { [name]: structuredClone(values[name]) } : {})),
          set: vi.fn(async (more) => Object.assign(values, structuredClone(more))),
        },
      },
    };
  });
  afterEach(() => {
    delete globalThis.__session;
  });

  it("reads a record only with a 32-byte key in padded standard base64 and a whole created above 0", () => {
    expect(readKeyRecord({ key: keyOf(1), created: 5 })).toMatchObject({ key: keyOf(1), created: 5 });
    // atob also takes these spellings of the same 32 bytes: unpadded, non-zero spare bits, embedded whitespace.
    const spareBits = keyOf(1).replace(/E=$/, "F=");
    expect(atob(spareBits)).toBe(atob(keyOf(1)));
    expect(atob(`${keyOf(1).slice(0, 20)} ${keyOf(1).slice(20)}`)).toBe(atob(keyOf(1)));
    for (const record of [{ key: keyOf(1).replace(/=+$/, ""), created: 5 }, { key: spareBits, created: 5 },
      { key: `${keyOf(1).slice(0, 20)} ${keyOf(1).slice(20)}`, created: 5 }, { key: keyOf(1), created: 0 }]) {
      expect(readKeyRecord(record), JSON.stringify(record)).toBeNull();
    }
    const short = btoa(String.fromCharCode(...new Uint8Array(31)));
    const long = btoa(String.fromCharCode(...new Uint8Array(33)));
    for (const record of [null, "x", {}, { key: short, created: 1 }, { key: long, created: 1 }, { key: "%%%", created: 1 },
      { key: keyOf(1), created: -1 }, { key: keyOf(1), created: 1.5 }, { key: keyOf(1), created: "1" }, { key: 7, created: 1 }]) {
      expect(readKeyRecord(record), JSON.stringify(record)).toBeNull();
    }
  });

  it("lets the earlier key win, and on equal times the smaller SHA-256 of the key", () => {
    const a = readKeyRecord({ key: keyOf(1), created: 10 });
    const b = readKeyRecord({ key: keyOf(2), created: 20 });
    expect(keyWins(a, b)).toBe(true);
    expect(keyWins(b, a)).toBe(false);
    const tieA = readKeyRecord({ key: keyOf(1), created: 10 });
    const tieB = readKeyRecord({ key: keyOf(2), created: 10 });
    const winner = smallerHash(keyOf(1), keyOf(2));
    expect(keyWins(tieA, tieB)).toBe(winner === keyOf(1));
    expect(keyWins(tieB, tieA)).toBe(winner === keyOf(2));
    expect(keyWins(tieA, tieA)).toBe(false);
  });

  it("makes the signed-in account's key once, and none while signed out", async () => {
    globalThis.__session = null;
    await ensurePrivacyKey();
    expect(values[PRIVACY_KEYS]).toBeUndefined();
    await expect(privacyKey()).rejects.toMatchObject({ code: "noKey" });

    globalThis.__session = { account: "acct-a" };
    values[PRIVACY_KEYS] = { "acct-b": { key: keyOf(9), created: 1 } };
    const before = Date.now();
    browser.storage.local.set.mockClear();
    await Promise.all([ensurePrivacyKey(), ensurePrivacyKey(), ensurePrivacyKey()]);
    // One key, written once: concurrent calls run one after another, so the later ones find it.
    expect(browser.storage.local.set).toHaveBeenCalledTimes(1);
    const made = values[PRIVACY_KEYS]["acct-a"];
    expect(bytesOf(made.key).length).toBe(32);
    expect(made.created).toBeGreaterThanOrEqual(before);
    expect(values[PRIVACY_KEYS]["acct-b"]).toEqual({ key: keyOf(9), created: 1 });
    expect(await privacyKey()).toEqual(bytesOf(made.key));
    await ensurePrivacyKey();
    expect(values[PRIVACY_KEYS]["acct-a"]).toEqual(made);
  });

  it("keeps a key received while the account's own is being made: the older key, never overwritten", async () => {
    const received = { key: keyOf(4), created: 5 };
    await Promise.all([ensurePrivacyKey(), receivePrivacyKey("acct-a", { type: "privacy_key", ...received })]);
    expect(values[PRIVACY_KEYS]["acct-a"]).toEqual(received);
    values = {};
    await Promise.all([receivePrivacyKey("acct-a", { type: "privacy_key", ...received }), ensurePrivacyKey()]);
    expect(values[PRIVACY_KEYS]["acct-a"]).toEqual(received);
  });

  it("is made by the background page when it loads", () => {
    const source = readFileSync(new URL("../agent/background.js", import.meta.url), "utf8");
    const body = parse(source, { ecmaVersion: "latest", sourceType: "module" }).body;
    const imported = body.find((n) => n.type === "ImportDeclaration" && n.source.value === "./modules/privacyKey.js");
    expect(imported?.specifiers.map((s) => s.imported.name)).toContain("ensurePrivacyKey");
    // A top-level call, its failure caught: `ensurePrivacyKey().catch(...)`.
    const calls = body.filter((n) => n.type === "ExpressionStatement" && n.expression.type === "CallExpression"
      && n.expression.callee.type === "MemberExpression" && n.expression.callee.object.type === "CallExpression"
      && n.expression.callee.object.callee.name === "ensurePrivacyKey");
    expect(calls).toHaveLength(1);
  });

  it("refuses a request's key read without a readable key for the signed-in account", async () => {
    for (const stored of [undefined, "x", {}, { "acct-a": { key: keyOf(1), created: -1 } }, { "acct-b": { key: keyOf(1), created: 1 } }]) {
      if (stored === undefined) delete values[PRIVACY_KEYS];
      else values[PRIVACY_KEYS] = stored;
      await expect(privacyKey(), JSON.stringify(stored)).rejects.toMatchObject({ code: "noKey" });
    }
    values[PRIVACY_KEYS] = { "acct-a": { key: keyOf(3), created: 1 } };
    expect(await privacyKey()).toEqual(bytesOf(keyOf(3)));
  });

  it("adopts a key on an empty account with the sender's time, and answers nothing", async () => {
    const message = { type: "privacy_key", key: keyOf(4), created: 77 };
    expect(await receivePrivacyKey("acct-a", message)).toEqual({ outcome: "adopted", answer: null });
    expect(values[PRIVACY_KEYS]["acct-a"]).toEqual({ key: keyOf(4), created: 77 });
    expect(await privacyKeyMessage("acct-a")).toEqual(message);
    expect(await privacyKeyMessage("acct-b")).toBeNull();
  });

  it("answers once with its own key when its own wins, adopts a winning key, and does nothing for its own key", async () => {
    values[PRIVACY_KEYS] = { "acct-a": { key: keyOf(1), created: 10 } };
    expect(await receivePrivacyKey("acct-a", { type: "privacy_key", key: keyOf(2), created: 20 }))
      .toEqual({ outcome: "answered", answer: { type: "privacy_key", key: keyOf(1), created: 10 } });
    expect(values[PRIVACY_KEYS]["acct-a"]).toEqual({ key: keyOf(1), created: 10 });
    expect(await receivePrivacyKey("acct-a", { type: "privacy_key", key: keyOf(1), created: 10 })).toEqual({ outcome: "same", answer: null });
    expect(await receivePrivacyKey("acct-a", { type: "privacy_key", key: keyOf(3), created: 5 })).toEqual({ outcome: "adopted", answer: null });
    expect(values[PRIVACY_KEYS]["acct-a"]).toEqual({ key: keyOf(3), created: 5 });
  });

  it("breaks a tie of equal times by the smaller SHA-256, from either side", async () => {
    const winner = smallerHash(keyOf(1), keyOf(2));
    const loser = winner === keyOf(1) ? keyOf(2) : keyOf(1);
    values[PRIVACY_KEYS] = { "acct-a": { key: winner, created: 10 } };
    expect((await receivePrivacyKey("acct-a", { type: "privacy_key", key: loser, created: 10 })).outcome).toBe("answered");
    values[PRIVACY_KEYS] = { "acct-a": { key: loser, created: 10 } };
    expect((await receivePrivacyKey("acct-a", { type: "privacy_key", key: winner, created: 10 })).outcome).toBe("adopted");
    expect(values[PRIVACY_KEYS]["acct-a"].key).toBe(winner);
  });

  it("ignores a message that does not read as a key, and stores nothing", async () => {
    values[PRIVACY_KEYS] = { "acct-a": { key: keyOf(1), created: 10 } };
    for (const message of [{ type: "privacy_key" }, { type: "privacy_key", key: keyOf(2) }, { type: "privacy_key", key: "abc", created: 1 },
      { type: "privacy_key", key: keyOf(2), created: -5 }]) {
      expect(await receivePrivacyKey("acct-a", message)).toEqual({ outcome: "ignored", answer: null });
    }
    expect(values[PRIVACY_KEYS]).toEqual({ "acct-a": { key: keyOf(1), created: 10 } });
  });
});

// ─── Devices ──────────────────────────────────────────────────────────────

const KEY_FILES = ["agent/modules/privacyKey.js", "agent/modules/privacyFilter/config.js", "agent/modules/privacyFilter/context.js",
  "agent/modules/privacyFilter/keyedId.js", "agent/modules/privacyFilter/cues.js"];

/** A signed-in session for `account` (the auth stub reads the account from it). */
const sessionOf = (account) => ({ ...structuredClone(SIGNED_IN), account });

/** A device signed in to `account`, holding `keys` (account → { key, created }). */
function device(id, relay, account, keys = {}) {
  const store = new DeviceStore({ supabaseSession: sessionOf(account), [PRIVACY_KEYS]: keys });
  return new BulletDevice(id, store, relay, {
    files: KEY_FILES,
    userId: account,
    stubs: {
      "agent/modules/supabaseAuth.js": {
        getAccessToken: async () => "synthetic-token",
        // A test can hold a session read where it lands (`store.beforeSession`), to change the account under it.
        getSession: async () => {
          if (store.beforeSession) await store.beforeSession();
          return store.values.supabaseSession ?? null;
        },
        accountOf: (session) => session.account ?? null,
      },
    },
  });
}

/** Lets every device finish what it is handling: a received message is handled after the transport's event returns,
 * and a connect's broadcast waits on a timer. */
const settle = () => vi.advanceTimersByTimeAsync(5000);

/** `d` connects (as `userId`, when given) and finishes handling the connect. */
async function connect(d, userId) {
  await d.connect(userId);
  await settle();
}

/** Delivers every pending key, and the answers they bring, until the relay is quiet. */
async function exchange(relay) {
  for (let round = 0; round < 20; round++) {
    await settle();
    if (relay.keyPending.length === 0) return;
    await relay.deliverKeys();
  }
  throw new Error("the key exchange never ended");
}

const keysOn = (d) => d.store.values[PRIVACY_KEYS] ?? {};
/** Every log line on `devices` that holds any of `keys`. */
const leaks = (devices, keys) => devices.flatMap((d) => d.logs.filter((line) => keys.some((key) => line.message.includes(key) || line.message.includes(key.replace(/=+$/, "")))));

describe("the exchange between devices", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("converges two devices on the older key: each sends its key on connect, the older answers once, the adopter sends nothing", async () => {
    const relay = new BulletRelay();
    const older = await device("A", relay, "acct-a", { "acct-a": { key: keyOf(1), created: 100 } }).start();
    const newer = await device("B", relay, "acct-a", { "acct-a": { key: keyOf(2), created: 200 } }).start();
    await connect(older);
    await connect(newer);
    await exchange(relay);
    for (const d of [older, newer]) expect(keysOn(d)["acct-a"]).toEqual({ key: keyOf(1), created: 100 });
    // A connects alone (its key reaches no one), B connects and sends its key; A answers once; B adopts and sends nothing.
    expect(relay.keySends.map((s) => [s.from, s.message.created])).toEqual([["A", 100], ["B", 200], ["A", 100]]);
    expect(leaks([older, newer], [keyOf(1), keyOf(2)])).toEqual([]);
  });

  it("converges on equal times by the smaller SHA-256, with the same bounded exchange", async () => {
    const winner = smallerHash(keyOf(1), keyOf(2));
    const loser = winner === keyOf(1) ? keyOf(2) : keyOf(1);
    for (const [first, second] of [[winner, loser], [loser, winner]]) {
      const relay = new BulletRelay();
      const a = await device("A", relay, "acct-a", { "acct-a": { key: first, created: 50 } }).start();
      const b = await device("B", relay, "acct-a", { "acct-a": { key: second, created: 50 } }).start();
      await connect(a);
      await connect(b);
      await exchange(relay);
      for (const d of [a, b]) expect(keysOn(d)["acct-a"]).toEqual({ key: winner, created: 50 });
      expect(relay.keySends.length).toBeLessThanOrEqual(3);
    }
  });

  it("converges three devices on the oldest key, whatever order they connect in", async () => {
    const records = { A: { key: keyOf(3), created: 300 }, B: { key: keyOf(1), created: 100 }, C: { key: keyOf(2), created: 200 } };
    for (const order of [["A", "B", "C"], ["C", "A", "B"], ["B", "C", "A"]]) {
      const relay = new BulletRelay();
      const devices = {};
      for (const id of order) devices[id] = await device(id, relay, "acct-a", { "acct-a": records[id] }).start();
      for (const id of order) {
        await connect(devices[id]);
        await exchange(relay);
      }
      for (const id of order) expect(keysOn(devices[id])["acct-a"], order.join("")).toEqual(records.B);
      // Each connect sends one key, and each receiving device answers at most once per key it receives.
      expect(relay.keySends.length).toBeLessThanOrEqual(3 + 2 * 3);
    }
  });

  it("gives a device with no key the account's key, and it sends nothing", async () => {
    const relay = new BulletRelay();
    const holder = await device("A", relay, "acct-a", { "acct-a": { key: keyOf(1), created: 100 } }).start();
    const empty = await device("B", relay, "acct-a").start();
    await connect(empty);
    await connect(holder);
    await exchange(relay);
    expect(keysOn(empty)["acct-a"]).toEqual({ key: keyOf(1), created: 100 });
    expect(relay.keySends.map((s) => s.from)).toEqual(["A"]);
  });

  it("never sends another account's key: only the key of the account the relay connected, while it is signed in", async () => {
    const relay = new BulletRelay();
    const keys = { "acct-a": { key: keyOf(1), created: 100 }, "acct-b": { key: keyOf(2), created: 200 } };
    const d = await device("D", relay, "acct-b", keys).start();
    // The relay still names the previous account (its pass was asked for before the switch): nothing is sent.
    await connect(d, "acct-a");
    expect(relay.keySends).toEqual([]);
    await d.disconnect();
    await connect(d, "acct-b");
    expect(relay.keySends.map((s) => s.message)).toEqual([{ type: "privacy_key", ...keys["acct-b"] }]);
    // Signed out while the connection is still open: a received key changes nothing, and nothing is answered.
    delete d.store.values.supabaseSession;
    await d.receive({ type: "privacy_key", key: keyOf(3), created: 1 });
    await settle();
    expect(relay.keySends.length).toBe(1);
    expect(keysOn(d)).toEqual(keys);
    expect(leaks([d], [keyOf(1), keyOf(2), keyOf(3)])).toEqual([]);
  });

  it("makes a new account's key at sign-in, before the connect that sends it", async () => {
    const relay = new BulletRelay();
    const d = await device("D", relay, "acct-n").start();
    delete d.store.values.supabaseSession;
    await d.sync.changeAccount(async () => { d.store.values.supabaseSession = sessionOf("acct-n"); }, true);
    await settle();
    const made = keysOn(d)["acct-n"];
    expect(readKeyRecord(made)).not.toBeNull();
    await d.listener()({ type: "message", data: JSON.stringify({ type: "connected", userId: "acct-n" }) });
    await settle();
    expect(relay.keySends.map((s) => s.message)).toEqual([{ type: "privacy_key", ...made }]);
    expect(leaks([d], [made.key])).toEqual([]);
  });

  it("drops a key send whose connection ended while it read the key: a later connection sends its own once", async () => {
    const relay = new BulletRelay();
    const keys = { "acct-a": { key: keyOf(1), created: 100 } };
    const d = await device("D", relay, "acct-a", keys).start();
    // Hold the first read of the keys (the send's), until the connection it was for has ended and another opened.
    let release = null;
    let reached;
    const held = new Promise((resolve) => { reached = resolve; });
    d.store.beforeGet = async (asked) => {
      const names = typeof asked === "string" ? [asked] : Array.isArray(asked) ? asked : Object.keys(asked ?? {});
      if (release !== null || !names.includes(PRIVACY_KEYS)) return;
      await new Promise((resolve) => { release = resolve; reached(); });
    };
    const first = d.connect("acct-a");
    await held;
    await d.disconnect();
    await connect(d, "acct-a");
    release();
    await first;
    await settle();
    expect(relay.keySends.map((s) => s.message)).toEqual([{ type: "privacy_key", ...keys["acct-a"] }]);
  });

  /** Holds `d`'s next read of `what` ("session" or the keys) until `release()`; `reached` settles when it is held. */
  function holdNext(d, what) {
    let release = null;
    let reach;
    const reached = new Promise((resolve) => { reach = resolve; });
    const hold = () => new Promise((resolve) => { release = resolve; reach(); });
    if (what === "session") {
      d.store.beforeSession = async () => {
        if (release === null) await hold();
      };
    } else {
      d.store.beforeGet = async (asked) => {
        const names = typeof asked === "string" ? [asked] : Array.isArray(asked) ? asked : Object.keys(asked ?? {});
        if (release === null && names.includes(PRIVACY_KEYS)) await hold();
      };
    }
    return { reached, release: () => release() };
  }

  it("sends no answer to a key whose connection ended while it was read: the next connection only sends its own", async () => {
    const relay = new BulletRelay();
    const own = { key: keyOf(1), created: 100 };
    const d = await device("D", relay, "acct-a", { "acct-a": own }).start();
    await connect(d, "acct-a");
    expect(relay.keySends.length).toBe(1);
    // A newer key arrives; this device's own wins and would be answered, but the connection ends while it is read.
    const held = holdNext(d, "keys");
    const received = d.receive({ type: "privacy_key", key: keyOf(2), created: 200 });
    await held.reached;
    await d.disconnect();
    await connect(d, "acct-a");
    held.release();
    await received;
    await settle();
    // The connect's own send on each connection, and no answer.
    expect(relay.keySends.map((s) => s.message)).toEqual([{ type: "privacy_key", ...own }, { type: "privacy_key", ...own }]);
    expect(keysOn(d)).toEqual({ "acct-a": own });
  });

  it("stores nothing from a key whose account changed while the account was read", async () => {
    const relay = new BulletRelay();
    const d = await device("D", relay, "acct-a", { "acct-a": { key: keyOf(1), created: 100 } }).start();
    await connect(d, "acct-a");
    // An older key of account A arrives; while the account is read, the user switches to account B (no key yet).
    const held = holdNext(d, "session");
    const received = d.receive({ type: "privacy_key", key: keyOf(3), created: 1 });
    await held.reached;
    await d.sync.changeAccount(async () => { d.store.values.supabaseSession = sessionOf("acct-b"); }, true);
    held.release();
    await received;
    await settle();
    // A's key stays A's, and B has only the key it made itself.
    expect(keysOn(d)["acct-a"]).toEqual({ key: keyOf(1), created: 100 });
    expect(Object.values(keysOn(d)).map((r) => r.key)).not.toContain(keyOf(3));
    expect(readKeyRecord(keysOn(d)["acct-b"])).not.toBeNull();
  });

  it("stores a received key under the signed-in account only", async () => {
    const relay = new BulletRelay();
    const d = await device("D", relay, "acct-b", { "acct-a": { key: keyOf(1), created: 100 } }).start();
    await connect(d, "acct-b");
    await d.receive({ type: "privacy_key", key: keyOf(5), created: 500 });
    await settle();
    expect(keysOn(d)).toEqual({ "acct-a": { key: keyOf(1), created: 100 }, "acct-b": { key: keyOf(5), created: 500 } });
  });
});

// ─── The shared vectors ───────────────────────────────────────────────────

// The `privacyKey` section of the shared Device Sync vectors (test/device-sync-vectors.json, byte-identical in every app):
// what a received key does, which messages are ignored, and where devices end.
const PK = JSON.parse(readFileSync(new URL("./device-sync-vectors.json", import.meta.url), "utf8")).privacyKey;

/** Every order of `list`. */
function orders(list) {
  if (list.length <= 1) return [list];
  return list.flatMap((first, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [first, ...rest]));
}

describe("the shared privacy key vectors", () => {
  let values;
  beforeEach(() => {
    values = {};
    globalThis.browser = {
      storage: {
        local: {
          get: vi.fn(async (name) => (Object.hasOwn(values, name) ? { [name]: structuredClone(values[name]) } : {})),
          set: vi.fn(async (more) => Object.assign(values, structuredClone(more))),
        },
      },
    };
  });

  it("names the key whose SHA-256 is smaller", () => {
    const other = PK.keys.smallerSha256 === "K1" ? "K2" : "K1";
    expect(smallerHash(PK.keys[PK.keys.smallerSha256], PK.keys[other])).toBe(PK.keys[PK.keys.smallerSha256]);
  });

  it.each(PK.receive.map((v) => [v.id, v]))("receive %s", async (_id, v) => {
    if (v.held !== null) values[PRIVACY_KEYS] = { "acct-a": v.held };
    const { answer } = await receivePrivacyKey("acct-a", { type: "privacy_key", ...v.received });
    expect(values[PRIVACY_KEYS]?.["acct-a"]).toEqual(v.store);
    expect(answer).toEqual(v.reply ? { type: "privacy_key", key: v.held.key, created: v.held.created } : null);
  });

  it.each(PK.malformed.map((v) => [v.id, v]))("malformed %s is ignored, with or without a key held", async (_id, v) => {
    for (const held of [null, { key: PK.keys.K2, created: 1767225600000 }]) {
      values = held === null ? {} : { [PRIVACY_KEYS]: { "acct-a": held } };
      const before = structuredClone(values);
      expect(await receivePrivacyKey("acct-a", v.message)).toEqual({ outcome: "ignored", answer: null });
      expect(values).toEqual(before);
    }
  });

  describe("converge", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each(PK.converge.map((v) => [v.id, v]))("%s, in every connect order", async (_id, v) => {
      for (const order of orders(v.devices.map((_record, i) => i))) {
        const relay = new BulletRelay();
        const devices = [];
        for (const i of order) devices.push(await device(`D${i}`, relay, "acct-a", { "acct-a": v.devices[i] }).start());
        // Every device connects and sends its key, then every message is delivered until the relay is quiet.
        for (const d of devices) await connect(d);
        await exchange(relay);
        for (const d of devices) expect(keysOn(d)["acct-a"], order.join("")).toEqual(v.final);
        expect(relay.keySends.length, order.join("")).toBeLessThanOrEqual(v.maxMessages);
        expect(leaks(devices, Object.values(PK.keys).filter((k) => k.length > 2))).toEqual([]);
      }
    });
  });
});
