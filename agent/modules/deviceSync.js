/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Device Sync Module - Always-On WebSocket Device Sync
 *
 * Maintains persistent WebSocket connection to sync relay worker for
 * auto-syncing prompt settings between TabMail instances (TB ↔ iOS).
 *
 * Protocol:
 * 1. Ask the sync relay worker for a one-time connect pass over HTTPS (POST /ws/pass, the Supabase JWT
 *    in the Authorization header)
 * 2. Connect via WebSocket with that pass only (wss://sync.tabmail.ai/ws?pass=..., sync.tabmail.dev in debug mode)
 * 3. The knowledge base, composition rules and action rules sync as labelled bullets
 *    (`bullet_state`, promptStore.js): each is sent on connect, after a local change, and after a
 *    merge of a peer's state that differed from this device's.
 * 4. Templates, disabled reminders, the task cache and the action config sync in `prompt_state`:
 *    on connect auto-broadcast with per-field timestamps, on local edit debounced (500ms), on
 *    receive per-field merge (newer wins). Its three text fields go out empty at epoch zero, which
 *    released apps skip; a released app's texts are imported as additions only.
 * 5. Received `bullet_state` and `prompt_state` are applied one after another, in arrival order
 *    (DS-RECEIVE); one that finds the prompt store busy is applied again shortly, holding nothing.
 * 6. On receive ai_cache_probe: respond with local AI cache hits
 * 7. On receive ai_cache_response: resolve pending probe promises
 * 8. The account's privacy key (`privacy_key`, privacyKey.js): sent on connect, and a received one is adopted
 *    or answered once (the oldest key wins). The key is never logged.
 *
 * No data is persisted on the server — pure sync relay.
 *
 * Thunderbird 145 MV3 WebExtension
 */

import { resolveActionConfig } from "./actionCompactConfig.js";
import { SYNC_FIELDS } from "./bullets.js";
import { log } from "./utils.js";
import { getDeviceSyncUrl, SETTINGS } from "./config.js";
import { ownServerFetch } from "./ownServerFetch.js";

const PFX = "[DeviceSync] ";

// Valid field names for sync
const VALID_FIELDS = ["composition", "action", "kb", "templates", "disabledReminders", "taskCache", "actionConfig"];
// The fields `prompt_state` still carries (the bullet fields, SYNC_FIELDS, go in `bullet_state`)
const LEGACY_FIELDS = VALID_FIELDS.filter((field) => !SYNC_FIELDS.includes(field));

// Field → storage key mapping
const FIELD_KEYS = {
  composition: "user_prompts:user_composition.md",
  action: "user_prompts:user_action.md",
  kb: "user_prompts:user_kb.md",
  templates: "user_templates",
  disabledReminders: "disabled_reminders_v2",
  taskCache: "task_execution_cache",
  actionConfig: "user_prompts:action_config",
};

// Field → per-field timestamp key mapping
const TIMESTAMP_KEYS = {
  composition: "device_sync_ts:composition",
  action: "device_sync_ts:action",
  kb: "device_sync_ts:kb",
  templates: "device_sync_ts:templates",
  disabledReminders: "device_sync_ts:disabledReminders",
  taskCache: "device_sync_ts:taskCache",
  actionConfig: "device_sync_ts:actionConfig",
};

// The disabled reminders before the v2 map: a list of hashes, read as the map until the map is written
const DISABLED_REMINDERS_V1_KEY = "disabled_reminders";

// Epoch 0 for new devices — prevents overwriting existing prompts
const EPOCH_ZERO = "1970-01-01T00:00:00.000Z";

// Auto-enabled storage key (default: true — user can disable in settings)
const AUTO_ENABLED_KEY = "device_sync_auto_enabled";

// Backup storage (legacy — migrated to prompt_history)
const BACKUP_KEY = "device_sync_backups";
const BROADCAST_DEBOUNCE_MS = SETTINGS.deviceSync?.broadcastDebounceMs ?? 500;

// Prompt history
const HISTORY_KEY = "prompt_history";
const HISTORY_MIGRATED_KEY = "prompt_history_migrated";
const MAX_HISTORY_ENTRIES = 100;
const HISTORY_DEBOUNCE_MS = SETTINGS.deviceSync.historyDebounceMs;

// The experiment owns the socket across background generations.
let connected = false;
let connectPromise = null;
let connectionGeneration = 0;
let transportListener = null;
// Fresh wake generations accept the parent's replay; explicit disconnect does not.
let transportDisconnected = false;

export function attachDeviceSyncTransportListener() {
  if (transportListener) return;
  const handleEvent = async event => {
    if (event.type === "close") {
      connected = false;
      notifyStatusListeners();
      await receivesEnded();
      return;
    }
    if (event.type === "reconnect") return connect();
    if (event.type === "open") { connected = true; notifyStatusListeners(); return; }
    if (event.type === "probe") { connected = true; return probeAllFields(); }
    if (event.type === "message") {
      connected = true;
      return handleMessage(event.data);
    }
  };
  const listener = event => {
    if (transportDisconnected) return;
    return handleEvent(event);
  };
  browser.tmDeviceSync.onEvent.addListener(listener);
  transportListener = listener;
}

function sendTransport(data) {
  return browser.tmDeviceSync.send(data);
}

// Debounce timer for auto-broadcast on local edits
let _broadcastDebounceTimer = null;
let _broadcastPendingFields = new Set();

// Status change listeners — pages register callbacks for real-time UI updates
const statusListeners = new Set();

// History debounce for local edits (2s quiet period)
let _historyDebounceTimer = null;
let _historyPendingFields = new Set();

// Pending AI cache probes (probeId → { resolve, timer, keys })
const _pendingProbes = new Map();

// DS-RECEIVE: received messages for the prompt store, applied one after another in arrival order. One refused
// as busy is applied again after SETTINGS.deviceSync.busyReapplyMs, holding nothing while it waits, and every
// message after it waits behind it. `receiveConnection` is renewed whenever the connection ends: every message
// still waiting from before is then dropped (peers send their state on the next connect). The chain and the
// count of waiting messages belong to one connection: a new connection starts its own, so its messages never
// wait for an apply of an older connection that has not returned (its hold ends with its lease, DS-LEASE).
// `heldParts` is how many parts of incomplete snapshots the engine held after the last bullet_state apply:
// they count toward the bound with the waiting messages, so a sender that keeps restarting with a part lost
// never makes the receiver hold more (DS-CHUNK); renewing the connection drops them.
let receiveChain = Promise.resolve();
let receiveConnection = 0;
let waitingReceives = 0;
let heldParts = 0;

// ─── Per-field Timestamps ───────────────────────────────────────────────

/**
 * Read per-field timestamps from storage.
 * Returns { composition: ISO, action: ISO, kb: ISO, templates: ISO }
 */
async function readTimestamps() {
  try {
    const keys = Object.values(TIMESTAMP_KEYS);
    const stored = await browser.storage.local.get(keys);
    const result = {};
    for (const [field, key] of Object.entries(TIMESTAMP_KEYS)) {
      result[field] = stored[key] || EPOCH_ZERO;
    }
    return result;
  } catch (e) {
    log(`${PFX}Error reading timestamps: ${e}`, "warn");
    const result = {};
    for (const field of VALID_FIELDS) result[field] = EPOCH_ZERO;
    return result;
  }
}

// ─── Prompt History ──────────────────────────────────────────────────────
// The history holds copies of the three texts, so it is read and written only in a hold of the prompt
// semaphore (DS-HISTORY), and saved only if the hold still holds it at the write.

/**
 * Record a snapshot of current prompt state in history, by a holder of the prompt semaphore.
 * @param {string} source - "local_edit", "reset", or "sync_receive"
 * @param {string[]} fields - Which fields changed
 * @param {() => boolean} holds - Whether the caller still holds the prompt semaphore (promptStore.js)
 * @param {Array} [templates] - The templates to record, when not the stored ones
 */
export async function recordHistory(source, fields, holds, templates) {
  await migrateBackupsToHistoryIfNeeded(holds);
  const state = await readLocalState(["templates"]);
  // What the store shows, defaults included for a field never saved (a raw read would record "").
  const { shownTexts } = await import("./promptStore.js");
  const texts = await shownTexts();
  const entry = {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    source,
    fields,
    composition: texts.composition,
    action: texts.action,
    kb: texts.kb,
    templatesJSON: JSON.stringify(templates ?? state.templates ?? []),
  };
  // The texts are stored AI text: each field's entries are kept beside it, so a restore brings its values back.
  if (texts.values && Object.keys(texts.values).length > 0) entry.values = texts.values;

  const stored = await browser.storage.local.get(HISTORY_KEY);
  const history = stored[HISTORY_KEY] || [];
  history.push(entry);
  while (history.length > MAX_HISTORY_ENTRIES) history.shift();
  if (!holds()) {
    log(`${PFX}History not recorded: the prompt semaphore was lost meanwhile (its lease)`);
    return;
  }
  await browser.storage.local.set({ [HISTORY_KEY]: history });
}

/**
 * A local edit's history: recorded after 2s of quiet, in its own hold (DS-HISTORY).
 * @param {string[]} fields - The fields the edit changed
 */
export function scheduleEditHistory(fields) {
  for (const field of fields) _historyPendingFields.add(field);
  if (_historyDebounceTimer) clearTimeout(_historyDebounceTimer);
  _historyDebounceTimer = setTimeout(async () => {
    _historyDebounceTimer = null;
    const pending = [..._historyPendingFields];
    _historyPendingFields.clear();
    try {
      const { withPromptStore } = await import("./promptStore.js");
      await withPromptStore((store) => store.recordHistory("local_edit", pending), { label: "history record" });
    } catch (e) {
      log(`${PFX}Debounced history record failed: ${e}`, "warn");
    }
  }, HISTORY_DEBOUNCE_MS);
}

/**
 * Load all history entries, through the prompt semaphore.
 * @returns {Promise<Array>} History entries (oldest first)
 */
export async function loadHistory() {
  const { withPromptStore } = await import("./promptStore.js");
  return withPromptStore((store) => store.history(), { label: "history load" });
}

/**
 * The history entries, for a holder of the prompt semaphore (promptStore.js).
 * @param {() => boolean} holds - Whether the caller still holds the prompt semaphore
 * @returns {Promise<Array>} History entries (oldest first)
 */
export async function readHistory(holds) {
  await migrateBackupsToHistoryIfNeeded(holds);
  const stored = await browser.storage.local.get(HISTORY_KEY);
  if (!holds()) throw Object.assign(new Error("the prompt semaphore was lost while the history was read"), { changed: true });
  return stored[HISTORY_KEY] || [];
}

/**
 * Restore all prompt fields from a history entry (DS-RESTORE): in one hold of the prompt semaphore, the
 * pre-restore state is recorded, the three texts put back as a captured edit (promptStore.js, which sends
 * them) and the templates written with a fresh timestamp, so the restore propagates to other devices.
 * @param {Object} entry - History entry to restore
 */
export async function restoreFromHistory(entry) {
  const { withPromptStore } = await import("./promptStore.js");
  await withPromptStore((store) => store.restore(entry), { label: "history restore" });
  log(`${PFX}Restored from history entry ${entry.id?.substring(0, 8)}`);

  // Broadcast the restored templates to peers
  await broadcastState(["templates"]);
}

/** A history restore's templates, written by its holder (promptStore.js) while `holds()`, with a fresh
 * timestamp. Returns whether they were written. */
export function writeRestoredTemplates(templates, holds) {
  return writeField("templates", templates, holds, { at: new Date().toISOString() });
}

/** A `prompt_state` field's reset to `value` with the epoch-zero timestamp, by its holder (promptStore.js)
 * while `holds()`. Returns whether it was written. */
export function writeFieldDefault(field, value, holds) {
  return writeField(field, value, holds, { at: EPOCH_ZERO });
}

/**
 * A `prompt_state` field (never a bullet field: those are the prompt store's) as stored, with its
 * timestamp: { value, updatedAt }. The disabled-reminders map of a device that has only the v1 list is
 * that list as a map, each entry at the field's timestamp; the next write of the map stores it as v2.
 * @param {string} field
 */
export async function readStoredField(field) {
  if (!LEGACY_FIELDS.includes(field)) throw new Error(`not a prompt_state field: ${field}`);
  const keys = [FIELD_KEYS[field], TIMESTAMP_KEYS[field], ...(field === "disabledReminders" ? [DISABLED_REMINDERS_V1_KEY] : [])];
  const stored = await browser.storage.local.get(keys);
  const updatedAt = stored[TIMESTAMP_KEYS[field]] || EPOCH_ZERO;
  let value = stored[FIELD_KEYS[field]];
  if (field === "disabledReminders" && !value && Array.isArray(stored[DISABLED_REMINDERS_V1_KEY])) {
    value = legacyArrayToCRDTMap(stored[DISABLED_REMINDERS_V1_KEY], updatedAt);
  }
  return { value, updatedAt };
}

/**
 * Writes a `prompt_state` field (never a bullet field), by its holder (promptStore.js) while `holds()` still
 * does at the write, with `extra` keys in the same write. A local edit (`edit`) is stamped now, in that
 * write, and then sent to peers and recorded in the history (noteLocalEdit); any other write (a received
 * merge, a restore, a reset) carries the timestamp `at` when given, and is not sent from here. Every writer
 * of these fields comes through here, so nothing else tells local edits from received ones.
 * Returns whether it was written.
 */
export async function writeField(field, value, holds, { at, edit = false, extra = {} } = {}) {
  if (!LEGACY_FIELDS.includes(field)) throw new Error(`not a prompt_state field: ${field}`);
  if (!holds()) return false;
  const stamp = edit ? new Date().toISOString() : at;
  await browser.storage.local.set({ [FIELD_KEYS[field]]: value, ...(stamp ? { [TIMESTAMP_KEYS[field]]: stamp } : {}), ...extra });
  if (edit) noteLocalEdit([field]);
  return true;
}

/**
 * One-time migration of existing device_sync_backups into prompt_history, by a holder of the prompt
 * semaphore: marked migrated with the entries it adds, in one write, so a migration whose hold ends
 * before saves nothing and runs again next time.
 * @param {() => boolean} holds - Whether the caller still holds the prompt semaphore
 */
async function migrateBackupsToHistoryIfNeeded(holds) {
  const migrated = await browser.storage.local.get(HISTORY_MIGRATED_KEY);
  if (migrated[HISTORY_MIGRATED_KEY]) return;

  const stored = await browser.storage.local.get(BACKUP_KEY);
  const backups = stored[BACKUP_KEY];
  if (!Array.isArray(backups) || backups.length === 0) {
    if (holds()) await browser.storage.local.set({ [HISTORY_MIGRATED_KEY]: true });
    return;
  }

  const entries = backups.map((backup) => ({
    id: crypto.randomUUID(),
    timestamp: backup.backedUpAt || backup.state?.updatedAt || EPOCH_ZERO,
    source: backup.source || "sync_receive",
    fields: ["composition", "action", "kb", "templates"],
    composition: backup.state?.composition || "",
    action: backup.state?.action || "",
    kb: backup.state?.kb || "",
    templatesJSON: JSON.stringify(backup.state?.templates || []),
  }));

  const existing = await browser.storage.local.get(HISTORY_KEY);
  const history = existing[HISTORY_KEY] || [];
  history.unshift(...entries); // prepend migrated entries (they're older)
  while (history.length > MAX_HISTORY_ENTRIES) history.shift();
  if (!holds()) return;
  await browser.storage.local.set({ [HISTORY_KEY]: history, [HISTORY_MIGRATED_KEY]: true });
  log(`${PFX}Migrated ${entries.length} backup(s) to prompt history`);
}

// ─── Status Listeners ───────────────────────────────────────────────────

function notifyStatusListeners() {
  for (const cb of statusListeners) {
    try {
      cb(connected);
    } catch (e) {
      log(`${PFX}Status listener error: ${e}`, "warn");
    }
  }
}

export function addStatusListener(callback) {
  statusListeners.add(callback);
  // New consumers read the parent transport; this mirror resets on background wake.
}

export function removeStatusListener(callback) {
  statusListeners.delete(callback);
}

// ─── Read / Broadcast State ─────────────────────────────────────────────

/**
 * Read current prompt state from browser.storage.local.
 * Includes per-field timestamps for merge decisions on the receiving end.
 * disabledReminders sends the full CRDT map (per-hash timestamps handle conflicts).
 * The three texts are read only by a holder of the prompt semaphore (the history); `texts: false` leaves
 * them empty, at epoch zero, unread (DS-LEGACY-OUT).
 * @param {string[]|null} fields - If specified, only include these fields
 * @param {{ texts?: boolean }} [options]
 */
async function readLocalState(fields = null, { texts = true } = {}) {
  try {
    const unread = texts ? [] : SYNC_FIELDS;
    const storageKeys = [
      ...Object.entries(FIELD_KEYS).filter(([field]) => !unread.includes(field)).map(([, key]) => key),
      ...Object.values(TIMESTAMP_KEYS),
      DISABLED_REMINDERS_V1_KEY,
    ];
    const stored = await browser.storage.local.get(storageKeys);
    const state = { updatedAt: new Date().toISOString() };

    for (const field of VALID_FIELDS) {
      if (fields && !fields.includes(field)) continue;

      if (unread.includes(field)) {
        state[field] = "";
        state[`${field}_updated_at`] = EPOCH_ZERO;
        continue;
      }
      if (field === "taskCache") {
        // Send full cache map (per-key CRDT merge on receive)
        state[field] = stored[FIELD_KEYS[field]] || {};
      } else if (field === "disabledReminders") {
        // Send CRDT map (per-hash timestamps handle conflicts); a device with only the v1 list sends it as one
        state[field] = stored[FIELD_KEYS[field]]
          || (Array.isArray(stored[DISABLED_REMINDERS_V1_KEY]) ? legacyArrayToCRDTMap(stored[DISABLED_REMINDERS_V1_KEY], stored[TIMESTAMP_KEYS[field]] || EPOCH_ZERO) : {});
      } else if (field === "templates") {
        state[field] = stored[FIELD_KEYS[field]] || [];
      } else if (field === "actionConfig") {
        state[field] = resolveActionConfig(stored[FIELD_KEYS[field]], stored[TIMESTAMP_KEYS[field]]);
      } else {
        state[field] = stored[FIELD_KEYS[field]] || "";
      }
      state[`${field}_updated_at`] = stored[TIMESTAMP_KEYS[field]] || EPOCH_ZERO;
    }

    return state;
  } catch (e) {
    log(`${PFX}Error reading local state: ${e}`, "error");
    return { updatedAt: new Date().toISOString() };
  }
}

/**
 * Broadcast prompt state to other connected clients.
 * @param {string[]|null} fields - If specified, only send these fields. null = all.
 */
export async function broadcastState(fields = null) {
  if (!connected) {
    return;
  }

  try {
    // DS-LEGACY-OUT: released apps skip a text field at epoch zero, and never receive this app's texts
    // here: a released receiver could remove its own bullets when this text lacked them.
    const state = await readLocalState(fields, { texts: false });
    await sendTransport(JSON.stringify({ type: "prompt_state", data: state }));
    log(`${PFX}Broadcast prompt_state (fields=${fields || "all"})`);
  } catch (e) {
    log(`${PFX}Error broadcasting state: ${e}`, "error");
  }
}

/**
 * Sends a bullet field's messages (DS-WIRE), by the holder of the prompt semaphore that read them
 * (promptStore.js). A closed or switched-off transport sends nothing: peers catch up at the next connect.
 * @param {string} field - A bullet field (SYNC_FIELDS)
 * @param {Object[]} messages - Its `bullet_state` parts
 */
export async function sendMessages(field, messages) {
  // A background page woken while the parent kept the socket open commits before startup re-attaches to
  // it: ask the parent, without connecting. The answer is not kept: a sync-off or sign-out while it is
  // awaited stays in force (checked after it).
  if (!connected && (await browser.tmDeviceSync.getState()) !== "open") return;
  if (transportDisconnected) return;
  try {
    for (const message of messages) await sendTransport(JSON.stringify(message));
    log(`${PFX}Sent bullet_state ${field} (${messages.length} part(s))`);
  } catch (e) {
    log(`${PFX}bullet_state ${field} could not be sent: ${e}`, "warn");
  }
}

// ─── Received messages for the prompt store (DS-RECEIVE) ───────────────

/**
 * Queues `apply` behind every received message before it. It runs only while its connection lasts: refused
 * as busy, it is tried again after SETTINGS.deviceSync.busyReapplyMs holding nothing, until it applies or
 * the connection ends. Past SETTINGS.deviceSync.maxWaitingReceives waiting, the connection is renewed.
 * @param {string} what - For the logs
 * @param {() => Promise<void>} apply - The message's apply, in its own hold of the prompt semaphore
 */
function enqueueReceive(what, apply) {
  if (waitingReceives + heldParts >= SETTINGS.deviceSync.maxWaitingReceives) {
    log(`${PFX}${waitingReceives} received messages are waiting and ${heldParts} parts of incomplete snapshots are held: the connection is renewed`, "warn");
    renewConnection().catch((e) => log(`${PFX}Renewing the connection failed: ${e}`, "warn"));
    return;
  }
  const connection = receiveConnection;
  waitingReceives += 1;
  receiveChain = receiveChain.then(async () => {
    try {
      await applyWhileConnected(what, apply, connection);
    } catch (e) {
      log(`${PFX}A received message (${what}) could not be applied: ${e}`, "error");
    } finally {
      if (connection === receiveConnection) waitingReceives -= 1;
    }
  });
  return receiveChain;
}

async function applyWhileConnected(what, apply, connection) {
  while (connection === receiveConnection) {
    try {
      await apply();
      return;
    } catch (e) {
      if (e?.busy !== true) throw e;
    }
    log(`${PFX}The prompt store stayed busy: a received message (${what}) is applied again shortly`, "warn");
    await new Promise((resolve) => setTimeout(resolve, SETTINGS.deviceSync.busyReapplyMs));
  }
  log(`${PFX}A received message (${what}) was dropped: its connection ended`);
}

/** The connection ended: every received message still waiting, and every incomplete snapshot, is dropped
 * (peers send their state on the next connect). */
async function receivesEnded() {
  receiveConnection += 1;
  receiveChain = Promise.resolve();
  waitingReceives = 0;
  heldParts = 0;
  const { bulletSyncDisconnected } = await import("./promptStore.js");
  bulletSyncDisconnected();
}

/** Too many received messages are waiting: the connection is ended and opened again (DS-RECEIVE). */
async function renewConnection() {
  await disconnect();
  await connect();
}

/** A received `bullet_state` part, merged in a hold of the prompt semaphore (DS-MERGE). DS-VALIDATE: a part
 * whose sender, field or snap is not a string is dropped before anything else is done with it. */
function receiveBulletState(parsed) {
  if (![parsed.sender, parsed.field, parsed.snap].every((value) => typeof value === "string")) {
    log(`${PFX}A bullet_state part dropped (its sender, field or snap is not a string)`, "error");
    return;
  }
  return enqueueReceive(`bullet_state ${parsed.field}`, async () => {
    const { withPromptStore, heldSnapshotParts } = await import("./promptStore.js");
    await withPromptStore((store) => store.receive(parsed), { label: "sync apply" });
    heldParts = heldSnapshotParts();
  });
}

// ─── Probe & Sync Now ───────────────────────────────────────────────────

/**
 * Request every `prompt_state` field from peers (routine probe), never the bullet fields: those arrive as
 * `bullet_state` when a peer connects or changes them (DS-NO-REQUEST).
 * Peers respond with their current state and timestamps; the existing
 * per-field merge logic handles conflict resolution automatically.
 */
async function probeAllFields() {
  if (!connected) return;
  try {
    await sendTransport(JSON.stringify({ type: "request_state", fields: LEGACY_FIELDS }));
    log(`${PFX}Probe: requested all fields from peers`);
  } catch (e) {
    log(`${PFX}Peer probe could not be sent: ${e}`, "warn");
  }
}

/**
 * Public "Sync Now" — broadcasts local state AND requests state from peers.
 * Used by manual sync buttons.
 */
/** DS-NO-REQUEST: the three bullet fields are sent on connect and on Sync Now, through the received-message
 * chain so a busy prompt store sends them shortly after. */
function sendBulletFields() {
  return enqueueReceive("bullet send", async () => {
    const { sendBulletState } = await import("./promptStore.js");
    await sendBulletState(SYNC_FIELDS);
  });
}

export async function syncNow() {
  if (!connected) {
    log(`${PFX}syncNow: not connected, attempting connect first`);
    await disconnect(); // Explicit user retry may bypass the parent's backoff.
    await connect();
    return; // connect will broadcastAllFields on success
  }
  await sendBulletFields();
  await broadcastState();
  await probeAllFields();
}

// ─── Reset Field to Default (Epoch-Zero Timestamp) ──────────────────────

/**
 * Reset a `prompt_state` field to its default value with epoch-zero timestamp (the bullet fields reset
 * through promptStore.js).
 * This prevents the default from overwriting customized rules on other devices.
 * After writing, requests the field from peers so they send back their (newer) data.
 * @param {string} field - One of LEGACY_FIELDS, e.g. "templates"
 * @param {string|Array} defaultValue - The bundled default value
 */
export async function resetFieldToDefault(field, defaultValue) {
  if (!LEGACY_FIELDS.includes(field)) {
    log(`${PFX}resetFieldToDefault: invalid field '${field}'`, "warn");
    return;
  }

  // In one hold of the prompt semaphore (the history holds the texts): the pre-reset state is recorded,
  // then the default written, checked at its write, without an auto-broadcast.
  const { withPromptStore } = await import("./promptStore.js");
  await withPromptStore((store) => store.resetField(field, defaultValue), { label: "field reset" });
  log(`${PFX}Reset field '${field}' to default (timestamp → epoch zero)`);

  // Request state from peers — if they have newer (customized) data, it syncs back
  if (connected) {
    try {
      await sendTransport(JSON.stringify({ type: "request_state", fields: [field] }));
      log(`${PFX}Requested state from peers for field '${field}'`);
    } catch (e) {
      log(`${PFX}Reset completed locally; peer request could not be sent: ${e}`, "warn");
    }
  }
}

// ─── Local Edits (Auto-Broadcast) ───────────────────────────────────────

/**
 * A local edit of `fields`, already stored with its timestamp: recorded in the history after a quiet period
 * (the history holds prompt text only, so an actionConfig entry would carry no diff) and sent to peers after
 * the broadcast debounce.
 * @param {string[]} fields
 */
function noteLocalEdit(fields) {
  for (const field of fields) _broadcastPendingFields.add(field);
  const historyFields = fields.filter((field) => field !== "actionConfig");
  if (historyFields.length > 0) scheduleEditHistory(historyFields);

  // Debounce broadcast: reset timer, broadcast after quiet period
  if (_broadcastDebounceTimer) clearTimeout(_broadcastDebounceTimer);
  _broadcastDebounceTimer = setTimeout(async () => {
    _broadcastDebounceTimer = null;
    const pending = [..._broadcastPendingFields];
    _broadcastPendingFields.clear();
    if (transportDisconnected) return;
    try {
      // A first wake may reach this debounce before late startup reconnects
      // the module to the already-open parent transport.
      if (!connected) await connect();
      await broadcastState(pending);
    } catch (e) {
      log(`${PFX}Debounced broadcast failed: ${e}`, "warn");
    }
  }, BROADCAST_DEBOUNCE_MS);
}

// ─── Handle Incoming Prompt State (Per-Field Merge) ─────────────────────

/**
 * Resolve the timestamp for a field from incoming data.
 * Fallback chain: per-field ts → global updatedAt → epoch 0
 */
function resolveIncomingTimestamp(data, field) {
  return data[`${field}_updated_at`] || data.updatedAt || EPOCH_ZERO;
}

function isValidActionConfig(config) {
  return typeof config === "object" && config !== null
    && Number.isInteger(config.compact_threshold) && config.compact_threshold > 0
    && Number.isInteger(config.compact_threshold_chars) && config.compact_threshold_chars > 0;
}

/**
 * Convert a legacy [String] array of disabled hashes to CRDT map format.
 * Used for backward compat when receiving from an older client.
 * @param {string[]} arr - Array of hash strings
 * @param {string} ts - Timestamp to use for all entries
 * @returns {Object} CRDT map {hash: {enabled, ts}}
 */
function legacyArrayToCRDTMap(arr, ts) {
  const map = {};
  for (const hash of arr) {
    if (typeof hash === "string") {
      map[hash] = { enabled: false, ts };
    }
  }
  return map;
}

/**
 * Handle incoming prompt_state from another client, in one hold of the prompt semaphore (`store`), so a
 * busy refusal applies the whole message again (DS-RECEIVE).
 *
 * Text fields (composition, action, kb) — a released app's text is imported as additions only
 * (DS-LEGACY-IN, promptStore.js: never a deletion, never ordered by its timestamp; skipped at epoch zero),
 * and a changed field is sent to peers as `bullet_state`.
 *
 * Templates: per-template CRDT merge by id (updatedAt comparison)
 * DisabledReminders: per-hash CRDT merge (ts comparison)
 * TaskCache: per-key CRDT merge (ts comparison)
 * ActionConfig: last-write-wins
 *
 * Records the state it replaces in the history before applying.
 */
async function handlePromptState(data, store) {
  const textFields = await store.receiveLegacy(data);
  if (textFields.length > 0) log(`${PFX}Imported a released device's texts as additions (${textFields.join(", ")})`);

  const willMergeTemplates = data.templates !== undefined && Array.isArray(data.templates)
    && resolveIncomingTimestamp(data, "templates") !== EPOCH_ZERO
    && data.templates.some((t) => t && typeof t.id === "string" && typeof t.name === "string");
  const willMergeReminders = data.disabledReminders !== undefined
    && resolveIncomingTimestamp(data, "disabledReminders") !== EPOCH_ZERO
    && (Array.isArray(data.disabledReminders) || (typeof data.disabledReminders === "object" && data.disabledReminders !== null));
  const willMergeTaskCache = data.taskCache !== undefined
    && resolveIncomingTimestamp(data, "taskCache") !== EPOCH_ZERO
    && typeof data.taskCache === "object" && data.taskCache !== null;

  // The templates before the merge, for the history entry of what it replaces (DS-HISTORY).
  const preMergeTemplates = (willMergeTemplates || willMergeReminders || willMergeTaskCache)
    ? (await readLocalState(["templates"])).templates : null;

  // ─── Templates: per-template CRDT merge — skip if epoch-zero ─────
  let templatesMerged = false;
  if (willMergeTemplates) {
    const validTemplates = data.templates.filter(
      (t) => t && typeof t.id === "string" && typeof t.name === "string"
    );
    const skipped = data.templates.length - validTemplates.length;
    if (skipped > 0) {
      log(`${PFX}Skipped ${skipped} invalid templates (missing id/name)`, "warn");
    }
    if (validTemplates.length > 0) {
      try {
        const { mergeTemplates, gcDeletedTemplates } = await import("./templateManager.js");
        const beforeTemplates = JSON.stringify((await browser.storage.local.get(FIELD_KEYS.templates))[FIELD_KEYS.templates] || []);
        await mergeTemplates(validTemplates, store);
        await gcDeletedTemplates(store);
        const afterTemplates = JSON.stringify((await browser.storage.local.get(FIELD_KEYS.templates))[FIELD_KEYS.templates] || []);
        templatesMerged = beforeTemplates !== afterTemplates;
      } catch (e) {
        if (e?.changed === true) throw e;
        log(`${PFX}Template CRDT merge failed: ${e}`, "warn");
      }
    }
  }

  // ─── DisabledReminders: per-hash CRDT merge — skip if epoch-zero ─
  let remindersMerged = false;
  if (willMergeReminders) {
    try {
      let incomingMap;

      if (Array.isArray(data.disabledReminders)) {
        const ts = resolveIncomingTimestamp(data, "disabledReminders");
        incomingMap = legacyArrayToCRDTMap(data.disabledReminders, ts);
        log(`${PFX}Converted legacy disabledReminders array (${data.disabledReminders.length} items) to CRDT map`);
      } else if (typeof data.disabledReminders === "object" && data.disabledReminders !== null) {
        incomingMap = data.disabledReminders;
      }

      if (incomingMap && Object.keys(incomingMap).length > 0) {
        const { mergeIncoming } = await import("./reminderStateStore.js");
        remindersMerged = (await mergeIncoming(incomingMap, store)) > 0;
      }
    } catch (e) {
      if (e?.changed === true) throw e;
      log(`${PFX}DisabledReminders CRDT merge failed: ${e}`, "warn");
    }
  }

  // ─── TaskCache: per-key CRDT merge — skip if epoch-zero ────────
  let taskCacheMerged = false;
  if (willMergeTaskCache && Object.keys(data.taskCache).length > 0) {
    try {
      const { mergeIncomingCache } = await import("./taskExecutionCache.js");
      // In this message's hold, never a nested acquire (DS-SEMAPHORE).
      taskCacheMerged = (await mergeIncomingCache(data.taskCache, store)) > 0;
    } catch (e) {
      // DS-RECEIVE: a hold that ended before the save applies the whole message again.
      if (e?.changed === true) throw e;
      log(`${PFX}TaskCache CRDT merge failed: ${e}`, "warn");
    }
  }

  // ─── ActionConfig: last-write-wins — an epoch-zero (never edited) ─
  // incoming timestamp is never newer than local, so it is skipped too. The local timestamp is read in this
  // hold, after the merges above: every local edit is written in a hold too, so none lands between this
  // read and the write below, and a write after this hold ended is refused (applied again, DS-RECEIVE).
  let actionConfigApplied = false;
  if (data.actionConfig !== undefined) {
    const incomingTs = data.actionConfig_updated_at || EPOCH_ZERO;
    const { updatedAt: localTs } = await store.field("actionConfig");
    if (incomingTs <= localTs) {
      log(`${PFX}Skipping actionConfig — not newer (incoming ${incomingTs} <= local ${localTs})`);
    } else if (!isValidActionConfig(data.actionConfig)) {
      log(`${PFX}Skipping actionConfig — invalid payload`, "warn");
    } else {
      const incomingConfig = {
        compact_threshold: data.actionConfig.compact_threshold,
        compact_threshold_chars: data.actionConfig.compact_threshold_chars,
      };
      await store.saveField("actionConfig", incomingConfig, { received: true, at: incomingTs });
      actionConfigApplied = true;
      log(`${PFX}actionConfig: LWW accept compact_threshold=${incomingConfig.compact_threshold}, compact_threshold_chars=${incomingConfig.compact_threshold_chars}`);
    }
  }

  const actuallyChanged = [
    ...(templatesMerged ? ["templates"] : []),
    ...(remindersMerged ? ["disabledReminders"] : []),
    ...(taskCacheMerged ? ["taskCache"] : []),
  ];
  if (actuallyChanged.length > 0) {
    // Recorded after the merge it describes: a failure loses only this entry.
    await recordHistory("sync_receive", actuallyChanged, () => store.holds(), preMergeTemplates).catch((e) => log(`${PFX}Failed to record history: ${e}`, "warn"));
  }
  if (actuallyChanged.length > 0 || actionConfigApplied) {
    log(`${PFX}Applied incoming prompt_state (${[...actuallyChanged, ...(actionConfigApplied ? ["actionConfig"] : [])].join(", ")})`);
  } else if (textFields.length === 0) {
    log(`${PFX}No fields to apply`);
  }
}

// ─── AI Cache Probe (Device Sync LLM Result Sharing) ─────────────────────

/**
 * Low-level probe: send probe request and wait for response.
 * Prefer probeAICache() for caller-facing usage.
 * @param {string[]} keys - Probe keys (headerMessageId without angle brackets)
 * @param {number} timeoutMs - Max wait time (default 2000)
 * @param {string[]} [fields] - Optional fields to request ("summary", "action")
 * @returns {Promise<Object|null>} - { "<key>": { summary?: {...}, action?: "..." } } or null
 */
export function probeAndWait(keys, timeoutMs = 2000, fields = undefined) {
  return new Promise((resolve) => {
    if (!connected) {
      resolve(null);
      return;
    }

    const probeId = crypto.randomUUID();
    const timer = setTimeout(() => {
      _pendingProbes.delete(probeId);
      resolve(null);
    }, timeoutMs);

    _pendingProbes.set(probeId, { resolve, timer, keys });

    try {
      const msg = { type: "ai_cache_probe", keys, probeId };
      if (fields) msg.fields = fields;
      sendTransport(JSON.stringify(msg)).catch(() => {
        clearTimeout(timer);
        _pendingProbes.delete(probeId);
        resolve(null);
      });
      log(`${PFX}Sent ai_cache_probe for [${keys.join(", ")}] fields=${fields || "all"} (probeId=${probeId.substring(0, 8)})`);
    } catch (e) {
      clearTimeout(timer);
      _pendingProbes.delete(probeId);
      resolve(null);
    }
  });
}

/**
 * Probe connected peers for a specific AI cache field.
 * Generates probe key from headerMessageId, sends targeted probe, returns just the field value.
 * @param {string} headerMessageId - Raw headerMessageId (angle brackets will be stripped)
 * @param {"summary"|"action"} field - Which field to probe for
 * @returns {Promise<Object|string|null>} Summary object, action string, or null
 */
export async function probeAICache(headerMessageId, field) {
  return (await probeAIEntry(headerMessageId, field))?.[field] || null;
}

/**
 * The peer's whole answer for one message when it holds `field`, so a field's siblings come with it (a reply's
 * `replyValues`, the entries of its ids); null otherwise.
 * @param {string} headerMessageId - Raw headerMessageId (angle brackets will be stripped)
 * @param {"summary"|"action"|"reply"} field - Which field to probe for
 * @returns {Promise<Object|null>}
 */
export async function probeAIEntry(headerMessageId, field) {
  const probeKey = headerMessageId.replace(/[<>]/g, "");
  const results = await probeAndWait([probeKey], undefined, [field]);
  const entry = results?.[probeKey];
  return entry?.[field] ? entry : null;
}

/**
 * Handle incoming ai_cache_probe — look up local IDB cache and respond.
 * This is called when another client asks if we have cached AI results.
 * Subclasses/callers must register a handler via setAICacheProbeHandler().
 */
let _aiCacheProbeHandler = null;

/**
 * Register a handler for AI cache probes. The handler receives an array
 * of message keys and should return { "<key>": { summary?: {...}, action?: "..." } }.
 * @param {function(string[]): Promise<Object>} handler
 */
export function setAICacheProbeHandler(handler) {
  _aiCacheProbeHandler = handler;
}

async function handleAICacheProbe(parsed) {
  if (!_aiCacheProbeHandler) return;
  if (!Array.isArray(parsed.keys) || parsed.keys.length === 0) return;

  try {
    const results = await _aiCacheProbeHandler(parsed.keys, parsed.fields);
    // Always respond (even with empty results) so the peer knows we're connected
    if (connected) {
      await sendTransport(JSON.stringify({
        type: "ai_cache_response",
        results: results || {},
        probeId: parsed.probeId,
      }));
      const hitKeys = Object.keys(results || {});
      log(`${PFX}Responded to ai_cache_probe for [${parsed.keys.join(", ")}] fields=${parsed.fields || "all"}: ${hitKeys.length} hit(s)${hitKeys.length ? " [" + hitKeys.join(", ") + "]" : ""} (probeId=${parsed.probeId?.substring(0, 8) || "??"})`);
    }
  } catch (e) {
    log(`${PFX}Error handling ai_cache_probe: ${e}`, "warn");
  }
}

function handleAICacheResponse(parsed) {
  const results = parsed.results;
  if (!results) return;

  // Resolve by probeId if present
  if (parsed.probeId && _pendingProbes.has(parsed.probeId)) {
    const probe = _pendingProbes.get(parsed.probeId);
    clearTimeout(probe.timer);
    _pendingProbes.delete(parsed.probeId);
    probe.resolve(results);
    const resolvedKeys = Object.keys(results);
    log(`${PFX}Resolved ai_cache_probe for [${probe.keys.join(", ")}]: ${resolvedKeys.length} hit(s)${resolvedKeys.length ? " [" + resolvedKeys.join(", ") + "]" : ""} (probeId=${parsed.probeId.substring(0, 8)})`);
    return;
  }

  // Fallback: resolve any pending probe whose keys overlap
  for (const [probeId, probe] of _pendingProbes) {
    const matchedKeys = probe.keys.filter((k) => results[k]);
    if (matchedKeys.length > 0) {
      clearTimeout(probe.timer);
      _pendingProbes.delete(probeId);
      probe.resolve(results);
      log(`${PFX}Resolved ai_cache_probe (fallback) for [${probe.keys.join(", ")}]: ${matchedKeys.length} hit(s) [${matchedKeys.join(", ")}] (probeId=${probeId.substring(0, 8)})`);
      return;
    }
  }
}

// ─── WebSocket Message Handler ──────────────────────────────────────────

async function handleMessage(rawData) {
  try {
    const parsed = JSON.parse(rawData);

    switch (parsed.type) {
      case "connected":
        log(`${PFX}Connected as user ${parsed.userId?.substring(0, 8)}...`);
        // The key first: it waits on nothing, and the peer probe below waits for answers.
        await sendPrivacyKey(parsed.userId).catch((e) => log(`${PFX}The privacy key was not sent: ${e?.message ?? e}`, "warn"));
        await sendBulletFields();
        // Virgin device (all timestamps epoch-zero): skip the prompt_state broadcast, probe peers instead.
        // Prevents default values from triggering LWW overwrites on established devices.
        {
          const timestamps = await readTimestamps();
          const allEpochZero = Object.values(timestamps).every((ts) => ts === EPOCH_ZERO);
          if (allEpochZero) {
            log(`${PFX}Virgin device — skipping broadcast, probing peers instead`);
            await probeAllFields();
          } else {
            await broadcastState().catch((e) => {
              log(`${PFX}Auto-broadcast on connect failed: ${e}`, "warn");
            });
          }
        }
        break;

      case "request_state": {

        const fields =
          Array.isArray(parsed.fields) && parsed.fields.length > 0
            ? parsed.fields.filter((f) => VALID_FIELDS.includes(f))
            : null;
        log(`${PFX}Received request_state — responding (fields=${fields || "all"})`);
        await broadcastState(fields);
        break;
      }

      case "prompt_state":
        if (parsed.data) {
          await enqueueReceive("prompt_state", async () => {
            const { withPromptStore } = await import("./promptStore.js");
            await withPromptStore((store) => handlePromptState(parsed.data, store).catch((e) => {
              // DS-RECEIVE: a write refused because this hold ended first (`changed`) is refused as busy, so
              // the whole message is applied again. Every store in it merges per item, newer wins, and
              // actionConfig is last-write-wins on timestamps read in the hold: applying it again changes
              // nothing twice and never puts an older value over a newer one.
              throw e?.changed === true ? Object.assign(new Error(`the received prompt_state was not saved: ${e.message}`), { busy: true }) : e;
            }), { label: "legacy sync apply" });
          });
        }
        break;

      case "bullet_state":
        await receiveBulletState(parsed);
        break;

      case "ai_cache_probe":

        await handleAICacheProbe(parsed);
        break;

      case "ai_cache_response":
        handleAICacheResponse(parsed);
        break;

      case "privacy_key":
        await enqueueReceive("privacy_key", () => receiveKey(parsed));
        break;

      case "pong":
        break;

      default:
        log(`${PFX}Unknown message type: ${parsed.type}`);
    }
  } catch (e) {
    log(`${PFX}Failed to parse message: ${e}`);
  }
}

// ─── Privacy key ────────────────────────────────────────────────────────

/** Sends the signed-in account's key on connect, only when that account is the one the relay connected (`userId`) and
 * the connection did not end while the key was read: an account change ends the connection before it stores the new
 * session, so no account's key reaches another account's devices. */
async function sendPrivacyKey(userId) {
  const connection = receiveConnection;
  const { currentAccountId, privacyKeyMessage } = await import("./privacyKey.js");
  const account = await currentAccountId();
  if (account === null || account !== userId) return;
  const message = await privacyKeyMessage(account);
  if (message === null || connection !== receiveConnection) return;
  await sendTransport(JSON.stringify(message));
}

/** A received key for the signed-in account: adopted, or answered once with this device's key when it wins. */
async function receiveKey(message) {
  const connection = receiveConnection;
  const { currentAccountId, receivePrivacyKey } = await import("./privacyKey.js");
  const account = await currentAccountId();
  // An account change ends the connection before it stores the new session: a read that ran across one names the new
  // account, which the key was not sent to.
  if (account === null || connection !== receiveConnection) return;
  const { outcome, answer } = await receivePrivacyKey(account, message);
  log(`${PFX}Privacy key received: ${outcome}`);
  if (answer !== null && connection === receiveConnection) await sendTransport(JSON.stringify(answer));
}

// ─── Connect / Disconnect ───────────────────────────────────────────────

/**
 * Connect to device sync worker via WebSocket.
 * Called automatically on startup (always-on sync).
 */
export function connect() {
  // An account change holds every connect until the new session is stored (changeAccount).
  if (accountChange) return accountChange.then(connect);
  transportDisconnected = false;
  if (connectPromise) return connectPromise;
  const generation = connectionGeneration;
  const pending = connectOnce(generation).finally(() => {
    if (connectPromise === pending) connectPromise = null;
  });
  connectPromise = pending;
  return pending;
}

async function connectOnce(generation) {
  if (!await isAutoEnabled() || generation !== connectionGeneration) return;
  const state = await browser.tmDeviceSync.getState();
  if (generation !== connectionGeneration) return;
  if (state === "open" || state === "connecting" || state === "retrying") {
    connected = state === "open";
    notifyStatusListeners();
    return;
  }
  const { getAccessToken } = await import("./supabaseAuth.js");
  const accessToken = await getAccessToken();
  if (!accessToken || generation !== connectionGeneration) return;
  const enabled = await isAutoEnabled();
  const workerUrl = await getDeviceSyncUrl();
  if (!enabled || generation !== connectionGeneration) return;
  // A fresh one-time pass for this connect; the token never goes in the socket's address.
  const pass = await requestConnectPass(workerUrl, accessToken);
  if (generation !== connectionGeneration) return;
  if (!pass) {
    // No pass takes the transport's own retry step, as a closed socket does (same backoff and cap,
    // then `reconnect`).
    await browser.tmDeviceSync.retryConnect();
    return;
  }
  const result = await browser.tmDeviceSync.connect(`${workerUrl.replace("https://", "wss://")}/ws?pass=${encodeURIComponent(pass)}`);
  if (generation !== connectionGeneration) return;
  connected = result === "open";
  notifyStatusListeners();
}

/**
 * A one-time pass for one Device Sync connect. The WebSocket API sends no Authorization header, so the
 * sign-in token goes in the header of this HTTPS request instead, and the socket opens with the pass. The
 * pass is good for one connect, for a few seconds. null on any failure.
 */
async function requestConnectPass(workerUrl, accessToken) {
  // One deadline for the whole request, headers AND body: an answer that never finishes would hold this
  // connect, and every connect call waiting on it, with no retry armed. Expiry aborts the request and
  // takes the failure path below.
  const abortController = new AbortController();
  const deadline = setTimeout(() => abortController.abort(), SETTINGS.deviceSync.passRequestTimeoutMs);
  try {
    const resp = await ownServerFetch(`${workerUrl}/ws/pass`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${accessToken}` },
      cache: "no-store",
      signal: abortController.signal,
    });
    if (!resp.ok) {
      // The refusal's body is not read: end its transfer now, so nothing of this request outlives its
      // answer (the deadline below is cleared on return).
      abortController.abort();
      log(`${PFX}Connect pass refused: status=${resp.status}`);
      return null;
    }
    const body = await resp.json();
    return typeof body?.pass === "string" && body.pass ? body.pass : null;
  } catch (e) {
    log(`${PFX}Connect pass request failed: ${e}`);
    return null;
  } finally {
    clearTimeout(deadline);
  }
}

/** Explicit sync-off/signout disconnect. Idle suspension leaves the parent socket intact. */
export async function disconnect() {
  transportDisconnected = true;
  ++connectionGeneration;
  connectPromise = null;
  connected = false;
  notifyStatusListeners();
  // Every received message still waiting is dropped; one being applied finishes (DS-RECEIVE).
  await receivesEnded();
  await browser.tmDeviceSync.disconnect();
}

/**
 * Sign-out's cleanup — clears timers, disconnects. An edit made while signed out is still stamped in its
 * write and recorded in the history (writeField), so it wins over older peers' values at the next connect
 * (DS-DEVICE). Idle suspension must retain the parent transport.
 */
export async function cleanupDeviceSync() {
  if (_broadcastDebounceTimer) {
    clearTimeout(_broadcastDebounceTimer);
    _broadcastDebounceTimer = null;
  }
  _broadcastPendingFields.clear();

  // Clear any pending AI cache probes
  for (const [, probe] of _pendingProbes) {
    clearTimeout(probe.timer);
    probe.resolve(null);
  }
  _pendingProbes.clear();

  await disconnect();
  log(`${PFX}Device sync cleaned up`);
}

// An account change in progress (changeAccount); null otherwise.
let accountChange = null;

/**
 * An account change (DS-DEVICE), from supabaseAuth's one session writer: leaves the current account's
 * devices, runs `storeSession` (the new session's write), then, when `signedIn`, connects as the new
 * account. No connection starts in between: a connect asked for meanwhile waits for the change, so none
 * is made with the session being replaced. The last connect is not awaited: it reads the token, and a
 * refresh it starts writes the session, after this change.
 */
export async function changeAccount(storeSession, signedIn) {
  let settle;
  accountChange = new Promise((resolve) => { settle = resolve; });
  try {
    try {
      await cleanupDeviceSync();
      log(`${PFX}The account changed: left the previous account's devices`);
    } catch (e) {
      log(`${PFX}Could not leave the previous account's devices: ${e}`, "error");
    }
    await storeSession();
  } finally {
    accountChange = null;
    settle();
  }
  if (!signedIn) return;
  // The new account's key, made when it has none, before the connect that sends it.
  await import("./privacyKey.js").then(({ ensurePrivacyKey }) => ensurePrivacyKey())
    .catch((e) => log(`${PFX}The new account's privacy key could not be made: ${e?.message ?? e}`, "error"));
  connect().catch((e) => log(`${PFX}Could not connect as the new account: ${e}`, "warn"));
}

/**
 * Check if device sync is currently connected
 */
export function isConnected() {
  return connected;
}

// ─── Auto-Enabled Toggle ─────────────────────────────────────────────

/**
 * Check if auto-sync is enabled (default: true).
 */
export async function isAutoEnabled() {
  try {
    const stored = await browser.storage.local.get({ [AUTO_ENABLED_KEY]: true });
    return !!stored[AUTO_ENABLED_KEY];
  } catch (e) {
    return true; // default enabled
  }
}

/**
 * Enable or disable auto-sync. When disabled, disconnects immediately.
 * When enabled, connects immediately.
 */
export async function setAutoEnabled(enabled) {
  await browser.storage.local.set({ [AUTO_ENABLED_KEY]: !!enabled });
  log(`${PFX}Auto-sync ${enabled ? "enabled" : "disabled"}`);
  if (enabled) {
    await connect();
  } else {
    await disconnect();
  }
}
