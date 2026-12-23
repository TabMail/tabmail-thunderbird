/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handlePrivacyChange, loadPrivacySettings } from "../config/modules/privacy.js";

const nodes = new Map();
beforeEach(() => {
  nodes.clear();
  for (const id of ["status", "privacy-device-sync", "privacy-opt-out-all-ai", "privacy-device-sync-warning", "privacy-opt-out-warning"])
    nodes.set(id, { checked: false, textContent: "", style: {} });
  globalThis.document = { getElementById: id => nodes.get(id) };
  globalThis.browser = {
    storage: { local: { get: vi.fn(async defaults => defaults) } },
    runtime: { sendMessage: vi.fn(async () => ({ ok: true })) },
  };
});
describe("Settings Device Sync ownership", () => {
  it.each([true, false])("routes toggle %s to the background owner", async enabled => {
    await handlePrivacyChange({ target: { id: "privacy-device-sync", checked: enabled } });
    expect(browser.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({ command: enabled ? "device-sync-enable" : "device-sync-disable" });
    expect(nodes.get("status").textContent).toBe(enabled ? "Device sync enabled." : "Device sync disabled: AI results will not sync between devices.");
  });
  // The page's one checkbox and the background's answers, each held until the test gives it.
  function heldChoices() {
    const answers = [];
    browser.runtime.sendMessage.mockImplementation(() => new Promise(resolve => { answers.push(resolve); }));
    const target = nodes.get("privacy-device-sync");
    target.id = "privacy-device-sync";
    const choices = [];
    return {
      choose(checked) {
        target.checked = checked;
        choices.push(handlePrivacyChange({ target }));
      },
      async answer(index, result = { ok: true }) {
        answers[index](result);
        await choices[index];
      },
      status: () => nodes.get("status").textContent,
    };
  }
  const says = enabled => enabled ? "Device sync enabled." : "Device sync disabled: AI results will not sync between devices.";

  it.each([[true, "later"], [false, "later"], [true, "earlier"], [false, "earlier"]])("two quick choices (%s first), the %s answered first: the status names only the later one (#477)", async (first, answered) => {
    const sync = heldChoices();
    sync.choose(first);
    sync.choose(!first);
    if (answered === "earlier") {
      await sync.answer(0);
      expect(sync.status()).toBe("");
      await sync.answer(1);
    } else {
      await sync.answer(1);
      expect(sync.status()).toBe(says(!first));
      await sync.answer(0);
    }
    expect(sync.status()).toBe(says(!first));
  });
  it.each([true, false])("a new choice (%s) takes the old one's status away at once, answered or refused (#477)", async choice => {
    const sync = heldChoices();
    sync.choose(!choice);
    await sync.answer(0);
    expect(sync.status()).toBe(says(!choice));
    sync.choose(choice);
    expect(sync.status()).toBe("");
    await expect(sync.answer(1, { ok: false, error: "synthetic failure" })).rejects.toThrow("synthetic failure");
    expect(sync.status()).toBe("");
    sync.choose(choice);
    await sync.answer(2);
    expect(sync.status()).toBe(says(choice));
  });
  it.each([true, false])("three quick choices ending on %s: the status ends on it (#477)", async last => {
    const sync = heldChoices();
    sync.choose(last);
    sync.choose(!last);
    await sync.answer(1);
    expect(sync.status()).toBe(says(!last));
    sync.choose(last);
    expect(sync.status()).toBe("");
    await sync.answer(2);
    await sync.answer(0);
    expect(sync.status()).toBe(says(last));
  });
  it("does not report success after a background refusal", async () => {
    browser.runtime.sendMessage.mockResolvedValue({ ok: false, error: "synthetic failure" });
    await expect(handlePrivacyChange({ target: { id: "privacy-device-sync", checked: true } })).rejects.toThrow("synthetic failure");
    expect(nodes.get("status").textContent).toBe("");
  });
  it("defaults sync to enabled when no preference has been stored", async () => {
    await loadPrivacySettings(async () => false, vi.fn());
    expect(browser.storage.local.get).toHaveBeenCalledWith({ device_sync_auto_enabled: true });
    expect(nodes.get("privacy-device-sync").checked).toBe(true);
    expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
  });
  it("reads the preference without starting a connection", async () => {
    browser.storage.local.get.mockResolvedValue({ device_sync_auto_enabled: false });
    await loadPrivacySettings(async () => false, vi.fn());
    expect(browser.storage.local.get).toHaveBeenCalledWith({ device_sync_auto_enabled: true });
    expect(nodes.get("privacy-device-sync").checked).toBe(false);
    expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
  });
});
