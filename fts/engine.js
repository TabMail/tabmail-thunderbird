/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// fts/engine.js
// FTS Engine - NOW USES NATIVE HELPER (not worker.js)
// Single entrypoint for FTS operations using native messaging

import { SETTINGS } from "../agent/modules/config.js";
import { log } from "../agent/modules/utils.js";
import { initNativeFts, nativeFtsSearch, nativeMemorySearch } from "./nativeEngine.js";
import { initRemovedAccountPurge, isRemovedAccountKey } from "./removedAccountPurge.js";
import {
  acquireFtsExclusiveOperation,
  clearOwnedFtsScanStatus,
  normalizeInterruptedFtsScanStatus,
  runFtsMembershipMutation,
  writeOwnedFtsScanStatus,
} from "./operationCoordinator.js";

let _inited = false;
let _initializationPromise = null;
let _embeddingRebuildPromise = null;
let _missingEmbeddingsAsked = false; // Once per start: an email that can never have one would be asked for again and again.
let _runtimeMessageHandler = null;

const FTS_ENGINE_DIAG = {
  missLogMax: SETTINGS.ftsEngineDiag?.missLogMax,
  missLogMinIntervalMs: SETTINGS.ftsEngineDiag?.missLogMinIntervalMs,
};

const FTS_ENGINE_DIAG_STATE = {
  missLogs: 0,
  missLastMs: 0,
  hostInfoEmptyLogs: 0,
  hostInfoEmptyLastMs: 0,
};

async function _runOwnedFtsScan(kind, status, body) {
  const lease = await acquireFtsExclusiveOperation(kind);
  try {
    await writeOwnedFtsScanStatus(lease, { ...status, startTime: Date.now() });
    return await body(lease);
  } finally {
    try { await clearOwnedFtsScanStatus(lease); } finally { lease.release(); }
  }
}

// A full smart reindex. For accounts whose attachment flags are not yet repaired, it also
// re-adds the already-indexed rows whose attachment flag is stale (fts/attachmentFlags.js).
function _runSmartReindex(reportProgress) {
  return _runOwnedFtsScan("smart", { scanType: "smart" }, async (lease) => {
    const { indexMessages } = await import("./indexer.js");
    const progressCallback = reportProgress ? async (p) => {
      await writeOwnedFtsScanStatus(lease, {
        scanType: "smart",
        progress: {
          folder: p.folder || "",
          totalIndexed: p.totalIndexed || 0,
          totalBatches: p.totalBatches || 0,
        },
      });
      browser.runtime.sendMessage({type:"ftsProgress", ...p});
    } : undefined;
    const scanResult = await indexMessages(ftsSearch, progressCallback);
    try {
      const { logSmartReindexRun } = await import("./maintenanceScheduler.js");
      await logSmartReindexRun(scanResult);
    } catch (logErr) {
      log(`[TMDBG FTS] Failed to log smart reindex: ${logErr.message}`, "warn");
    }
    return scanResult;
  });
}

// Command interface for runtime messaging
function attachCommandInterface() {
  const onMsg = (msg, _sender, sendResponse) => {
    if (msg && msg.type === "fts") {
      console.log(`[FTS Engine] Processing FTS command: ${msg.cmd}`);
      
      // Handle async commands using sendResponse pattern (NOT async listener!)
      (async () => {
        try {
          switch (msg.cmd) {
            case "search": {
              const { q, from, to, limit, ignoreDate, sort, marks } = msg;
              const result = await ftsSearch.search(q, { from, to, limit, ignoreDate, sort, marks });
              console.log(`[FTS Engine] Search completed, returning ${Array.isArray(result) ? result.length : 'non-array'} results`);
              sendResponse(result);
              return;
            }
            case "reindexAll": {
              const result = await _runOwnedFtsScan("reindex", { scanType: "reindex" }, async (lease) => {
                await browser.storage.local.set({ "fts_initial_scan_complete": false });
                await ftsSearch.clearIndex();
                await ftsSearch.clearCheckpoints();
                await nativeFtsSearch.markVersionAsIndexed();
                log("[TMDBG FTS] Marked current host version as indexed (reindex started)");
                const { indexMessages } = await import("./indexer.js");
                const progressCallback = msg.progress ? async (p) => {
                  await writeOwnedFtsScanStatus(lease, {
                    scanType: "reindex",
                    progress: {
                      folder: p.folder || "",
                      totalIndexed: p.totalIndexed || 0,
                      totalBatches: p.totalBatches || 0,
                    },
                  });
                  browser.runtime.sendMessage({type:"ftsProgress", ...p});
                } : undefined;
                const scanResult = await indexMessages(ftsSearch, progressCallback);
                await browser.storage.local.set({ "fts_initial_scan_complete": true });
                return scanResult;
              });
              sendResponse(result);
              return;
            }
            case "smartReindex": {
              sendResponse(await _runSmartReindex(!!msg.progress));
              return;
            }
            case "pause": {
              const { pauseIndexer } = await import("./indexer.js");
              const result = await pauseIndexer();
              sendResponse(result);
              return;
            }
            case "resume": {
              const { resumeIndexer } = await import("./indexer.js");
              const result = await resumeIndexer();
              sendResponse(result);
              return;
            }
            case "stats": 
              sendResponse(await ftsSearch.stats());
              return;
            case "clear": 
              await _runOwnedFtsScan("clear", { scanType: "clear" }, async () => {
                await ftsSearch.clearIndex();
                await ftsSearch.clearCheckpoints();
                await browser.storage.local.remove("fts_initial_scan_complete");
                await nativeFtsSearch.markVersionAsIndexed();
              });
              log("[TMDBG FTS] Index cleared and initial scan flags reset");
              sendResponse({ ok: true });
              return;
            case "optimize": {
              const result = await _runOwnedFtsScan(
                "optimize",
                { scanType: "optimize" },
                async () => ftsSearch.optimize(),
              );
              sendResponse(result);
              return;
            }
            case "clearCheckpoints":
              sendResponse(await ftsSearch.clearCheckpoints());
              return;
            case "debugCheckpoints":
              sendResponse(await ftsSearch.debugCheckpoints());
              return;
            case "removeBatch": 
              sendResponse(await ftsSearch.removeBatch(msg.ids || []));
              return;
            case "indexBatch": 
              sendResponse(await ftsSearch.indexBatch(msg.rows || []));
              return;
            case "debugSample":
              sendResponse(await ftsSearch.debugSample());
              return;
            case "getAttachmentFlags":
              sendResponse(await ftsSearch.getAttachmentFlags(msg.msgIds || []));
              return;
            case "readSources":
              sendResponse(await ftsSearch.readSources({ msgIds: msg.msgIds, memIds: msg.memIds, maxUnits: msg.maxUnits }));
              return;
            case "rewriteStoredIcs": {
              const { rewriteStoredIcs } = await import("./indexer.js");
              const { msgId, folderId, weId, parsedIcsAttachments } = msg;
              sendResponse(await rewriteStoredIcs(ftsSearch, { msgId, folderId, weId, parsedIcsAttachments }));
              return;
            }
            case "getMessageByMsgId": {
              const { msgId } = msg;
              try {
                const hostInfo = nativeFtsSearch.getHostInfo();
                const now = Date.now();
                const maxLogs = Number(FTS_ENGINE_DIAG?.missLogMax) || 0;
                const minIntervalMs = Number(FTS_ENGINE_DIAG?.missLogMinIntervalMs) || 0;
                if (
                  !hostInfo &&
                  FTS_ENGINE_DIAG_STATE.hostInfoEmptyLogs < maxLogs &&
                  (now - FTS_ENGINE_DIAG_STATE.hostInfoEmptyLastMs) >= minIntervalMs
                ) {
                  FTS_ENGINE_DIAG_STATE.hostInfoEmptyLogs += 1;
                  FTS_ENGINE_DIAG_STATE.hostInfoEmptyLastMs = now;
                  log(`[TMDBG SnippetDiag][BG] [TMDBG FTS] getMessageByMsgId called but hostInfo is empty`, "warn");
                }
              } catch (_) {}
              const res = await ftsSearch.getMessageByMsgId(msgId);
              if (!res) {
                try {
                  const now = Date.now();
                  const maxLogs = Number(FTS_ENGINE_DIAG?.missLogMax) || 0;
                  const minIntervalMs = Number(FTS_ENGINE_DIAG?.missLogMinIntervalMs) || 0;
                  if (
                    FTS_ENGINE_DIAG_STATE.missLogs < maxLogs &&
                    (now - FTS_ENGINE_DIAG_STATE.missLastMs) >= minIntervalMs
                  ) {
                    FTS_ENGINE_DIAG_STATE.missLogs += 1;
                    FTS_ENGINE_DIAG_STATE.missLastMs = now;
                    log(`[TMDBG SnippetDiag][BG] [TMDBG FTS] getMessageByMsgId miss: ${String(msgId).slice(0, 120)}`, "warn");
                  }
                } catch (_) {}
              }
              sendResponse(res);
              return;
            }
            case "resetInitialScan": {
              await _runOwnedFtsScan("reset", { scanType: "reset" }, async () => {
                await browser.storage.local.remove("fts_initial_scan_complete");
              });
              log("[TMDBG FTS] Initial scan flag reset");
              sendResponse({ ok: true });
              return;
            }
            case "getInitialScanStatus": {
              const stored = await browser.storage.local.get(["fts_initial_scan_complete", "fts_scan_status"]);
              sendResponse({
                initialComplete: stored.fts_initial_scan_complete || false,
                scanStatus: stored.fts_scan_status || { isScanning: false, scanType: "none" }
              });
              return;
            }
            case "flushIncremental": {
              const { flushPendingUpdates } = await import("./incrementalIndexer.js");
              await flushPendingUpdates();
              sendResponse({ ok: true });
              return;
            }
            case "incrementalStatus": {
              const { getIncrementalIndexerStatus } = await import("./incrementalIndexer.js");
              sendResponse(await getIncrementalIndexerStatus());
              return;
            }
            case "maintenanceStatus": {
              const { getMaintenanceStatus } = await import("./maintenanceScheduler.js");
              sendResponse(await getMaintenanceStatus());
              return;
            }
            case "maintenanceTrigger": {
              const { triggerMaintenanceScan } = await import("./maintenanceScheduler.js");

              // Create progress callback if requested (for manual triggers from settings page)
              const maintProgressCb = msg.progress ? (p) => {
                browser.runtime.sendMessage({
                  type: "ftsProgress", scanType: "maintenance",
                  folder: p.folder || "", folderIndexed: p.folderIndexed || 0,
                  totalIndexed: p.totalIndexed || 0, totalBatches: p.totalBatches || 0,
                }).catch(() => {});
              } : null;

              const result = await triggerMaintenanceScan(msg.scheduleType || 'hourly', !!msg.force, maintProgressCb);
              sendResponse(result);
              return;
            }
            case "cleanupTrigger": {
              const { triggerCleanupScan } = await import("./maintenanceScheduler.js");
              const result = await triggerCleanupScan(msg.scheduleType || 'daily');
              sendResponse(result);
              return;
            }
            case "maintenanceUpdate": {
              const { updateMaintenanceSettings } = await import("./maintenanceScheduler.js");
              sendResponse(await updateMaintenanceSettings(msg.settings || {}));
              return;
            }
            case "maintenanceDebug": {
              const { debugMaintenanceAlarms } = await import("./maintenanceScheduler.js");
              sendResponse(await debugMaintenanceAlarms());
              return;
            }
            case "getHostInfo": {
              // Return native host info (version, install path, etc.)
              const hostInfo = nativeFtsSearch.getHostInfo();
              sendResponse({
                ok: true,
                connected: !!hostInfo,
                hostVersion: hostInfo?.hostVersion || null,
                hostInfo: hostInfo || null,
              });
              return;
            }
            case "checkReindexNeeded": {
              // Check if reindex is needed due to minor version bump
              const result = await nativeFtsSearch.checkReindexNeeded();
              sendResponse(result);
              return;
            }
            case "markVersionAsIndexed": {
              // Mark current version as indexed (called after successful reindex)
              await nativeFtsSearch.markVersionAsIndexed();
              sendResponse({ ok: true });
              return;
            }
            case "rebuildEmbeddings": {
              const result = await _runOwnedFtsScan(
                "embedding",
                { scanType: "embeddingRebuild" },
                async (lease) => {
                  const rebuildProgressCb = (p) => {
                    writeOwnedFtsScanStatus(lease, {
                      scanType: "embeddingRebuild",
                      progress: { phase: p.phase, processed: p.processed, embedded: p.embedded, total: p.total },
                    }).catch(() => {});
                    browser.runtime.sendMessage({
                      type: "ftsProgress", scanType: "embeddingRebuild",
                      phase: p.phase, processed: p.processed, embedded: p.embedded, total: p.total,
                    }).catch(() => {});
                  };
                  return nativeFtsSearch.rebuildEmbeddings(rebuildProgressCb);
                },
              );

              if (result?.ok) {
                await nativeFtsSearch.markVersionAsIndexed();
              }
              sendResponse(result);
              return;
            }
            case "manualCheckAndUpdateHost": {
              // Manually check for native FTS updates
              const result = await nativeFtsSearch.manualCheckAndUpdateHost();
              sendResponse(result);
              return;
            }
            // Memory database commands (separate from email FTS)
            case "memorySearch": {
              const { q, ids, from, to, limit, ignoreDate, previewChars, marks } = msg;
              const result = await memorySearch.search(q, { ids, from, to, limit, ignoreDate, previewChars, marks });
              log(`[FTS Engine] Memory search completed, returning ${Array.isArray(result) ? result.length : 'non-array'} results`);
              sendResponse(result);
              return;
            }
            case "memoryIndexBatch": {
              const result = await memorySearch.indexBatch(msg.rows || []);
              sendResponse(result);
              return;
            }
            case "memoryStats":
              sendResponse(await memorySearch.stats());
              return;
            case "memoryClear":
              sendResponse(await memorySearch.clear());
              return;
            case "memoryTrim":
              sendResponse(await memorySearch.trim());
              return;
            case "memoryRemoveBatch":
              sendResponse(await memorySearch.removeBatch(msg.ids || []));
              return;
            case "memoryDebugSample":
              sendResponse(await memorySearch.debugSample());
              return;
            case "memoryRead":
              sendResponse(await memorySearch.read(msg.timestampMs, msg.toleranceMs));
              return;
            default: 
              sendResponse({ error: "Unknown FTS command: " + msg.cmd });
              return;
          }
        } catch (e) {
          log(`[TMDBG FTS] Command '${msg.cmd}' failed: ${e}`, "error");
          sendResponse({ error: String(e?.message || e) });
        }
      })();
      
      return true; // Keep channel open for async response
    }
    // Return nothing - let other listeners handle this message
  };
  
  // Avoid duplicate listeners on reload
  try {
    if (_runtimeMessageHandler) {
      browser.runtime.onMessage.removeListener(_runtimeMessageHandler);
    }
  } catch (_) {}

  _runtimeMessageHandler = onMsg;
  browser.runtime.onMessage.addListener(_runtimeMessageHandler);
  console.log(`[FTS Engine] Runtime message handler attached`);
}

// Initialize FTS engine
export function initFtsEngine() {
  if (_inited) {
    log("[TMDBG FTS] Already initialized");
    return Promise.resolve(ftsSearch);
  }
  if (_initializationPromise) return _initializationPromise;

  const initialization = _initFtsEngineOnce();
  _initializationPromise = initialization;
  initialization.then(
    () => { if (_initializationPromise === initialization) _initializationPromise = null; },
    () => { if (_initializationPromise === initialization) _initializationPromise = null; },
  );
  return initialization;
}

async function _initFtsEngineOnce() {

  log("[TMDBG FTS] Starting FTS engine initialization");
  log("[TMDBG FTS] Using NATIVE FTS HELPER (not worker.js)");
  log("[TMDBG FTS] Initializing worker and database");

  try {
    // Attached before the helper connects, so a page's request gets what a
    // direct call here gets: it waits while the helper connects, and gets the
    // helper's error at once while the helper is missing (#175). Nothing that
    // can fail runs before initNativeFts claims the helper: a startup that
    // failed earlier would leave the background's recheck nothing to retry.
    attachCommandInterface();
    await initNativeFts();
    // Finish removing the rows of every account removed so far, as soon as
    // the helper is up and before any later startup step that can fail. Runs
    // in the background under the exclusive FTS lease; a failure keeps the
    // record.
    initRemovedAccountPurge(ftsSearch).catch((e) => {
      log(`[TMDBG FTS] Removed account purge failed: ${e}`, "warn");
    });
    // A scan status left over from an interrupted session would otherwise show
    // as a live scan until the next one (with incremental indexing off, nothing
    // else clears it).
    await normalizeInterruptedFtsScanStatus();

    // Check if embeddings need rebuilding AFTER command interface is registered.
    // Three triggers: (1) schema version bump, (2) missing embeddings (state-based), (3) an interrupted rebuild.
    // Without one of them, emails that lack an embedding while others have it get theirs, and only those (4).
    try {
      let needsRebuild = false;
      let missing = 0;
      let rebuildReason = "";

      // Trigger 1: schema version change (e.g., DB schema/tokenizer/model updates)
      const versionCheck = await nativeFtsSearch.checkReindexNeeded();
      if (versionCheck.needsReindex) {
        needsRebuild = true;
        rebuildReason = `schema version upgrade ${versionCheck.lastSchemaVersion} → ${versionCheck.currentSchemaVersion}`;
      } else if (versionCheck.isFirstRun) {
        await nativeFtsSearch.markVersionAsIndexed();
      }

      // Trigger 2: embeddings missing (catches failed migrations like the 0.7.0 race bug)
      if (!needsRebuild) {
        const stats = await nativeFtsSearch.stats();
        if (stats.docs > 0 && (!stats.vecDocs || stats.vecDocs === 0)) {
          needsRebuild = true;
          rebuildReason = `missing embeddings (${stats.docs} FTS docs, 0 vec docs)`;
        } else {
          missing = stats.docs - stats.vecDocs;
        }
      }

      // Trigger 3: interrupted rebuild (resume from checkpoint)
      if (!needsRebuild) {
        try {
          const stored = await browser.storage.local.get("fts_embedding_rebuild_status");
          const saved = stored.fts_embedding_rebuild_status;
          if (saved?.interrupted) {
            needsRebuild = true;
            rebuildReason = `interrupted rebuild (email ${saved.emailProcessed || 0}/${saved.emailTotal || '?'})`;
          }
        } catch (_) {}
      }

      // Trigger 4: some emails have none (indexed before the model was there, or left by a refill of an older version)
      const onlyMissing = !needsRebuild && missing > 0 && !_missingEmbeddingsAsked && nativeFtsSearch.canFillMissingEmbeddings();
      if (onlyMissing) {
        _missingEmbeddingsAsked = true;
        needsRebuild = true;
        rebuildReason = `${missing} emails without an embedding`;
      }

      if (needsRebuild && !_embeddingRebuildPromise) {
        log(`[TMDBG FTS] 🔄 Embedding rebuild needed: ${rebuildReason}`);
        log(`[TMDBG FTS] Auto-rebuilding embeddings (non-destructive, FTS5 index preserved)`);

        // Non-destructive: rebuild embeddings from existing FTS data via native RPC.
        // Uses batch-based RPC so FTS search remains accessible during rebuild.
        const rebuild = _runOwnedFtsScan("embedding", { scanType: "embeddingRebuild" }, async (lease) => {
          const rebuildProgress = (p) => {
            writeOwnedFtsScanStatus(lease, {
              scanType: "embeddingRebuild",
              progress: { phase: p.phase, processed: p.processed, embedded: p.embedded, total: p.total },
            }).catch(() => {});
            browser.runtime.sendMessage({
              type: "ftsProgress", scanType: "embeddingRebuild",
              phase: p.phase, processed: p.processed, embedded: p.embedded, total: p.total,
            }).catch(() => {});
          };
          return onlyMissing
            ? nativeFtsSearch.fillMissingEmbeddings(missing, rebuildProgress)
            : nativeFtsSearch.rebuildEmbeddings(rebuildProgress);
        }).then(async (result) => {
          if (result?.ok) {
            log(`[TMDBG FTS] ✅ Embedding rebuild completed: ${result.emailEmbedded}/${result.emailTotal} emails, ${result.memoryEmbedded}/${result.memoryTotal} memory`);
            // Not after only the missing ones: a helper that updated itself in this start to another schema version
            // needs the whole refill at the next.
            if (!onlyMissing) await nativeFtsSearch.markVersionAsIndexed();
          } else {
            log(`[TMDBG FTS] ❌ Embedding rebuild failed: ${result?.error || "unknown error"}`, "error");
          }
        }).catch(async (e) => {
          log(`[TMDBG FTS] ❌ Embedding rebuild error: ${e.message}`, "error");
        });
        _embeddingRebuildPromise = rebuild;
        rebuild.then(() => {
          if (_embeddingRebuildPromise === rebuild) _embeddingRebuildPromise = null;
        });
      }
    } catch (e) {
      log(`[TMDBG FTS] Init embedding check failed (non-fatal): ${e}`, "warn");
    }

    // Initialize incremental indexer for automatic updates
    try {
      const { initIncrementalIndexer } = await import("./incrementalIndexer.js");
      await initIncrementalIndexer(ftsSearch);
      log("[TMDBG FTS] Incremental indexer initialized");
    } catch (e) {
      log(`[TMDBG FTS] Failed to initialize incremental indexer: ${e}`, "error");
      // Without this indexer there is no startup reconciliation. Keep engine
      // initialization retryable instead of reporting a healthy FTS startup.
      throw e;
    }

    // Initialize maintenance scheduler for periodic scans
    try {
      const { initMaintenanceScheduler } = await import("./maintenanceScheduler.js");
      await initMaintenanceScheduler(ftsSearch);
      log("[TMDBG FTS] Maintenance scheduler initialized");
    } catch (e) {
      log(`[TMDBG FTS] Failed to initialize maintenance scheduler: ${e}`, "error");
    }

    // Rows indexed before the attachment fix all say "no attachments"; a full smart reindex
    // re-adds them account by account (fts/attachmentFlags.js). It runs at each startup while a
    // loaded account is not yet repaired. An index whose initial scan has not finished is
    // repaired by that scan instead.
    try {
      const { getAttachmentRepairedAccounts } = await import("./attachmentFlags.js");
      const { fts_initial_scan_complete } = await browser.storage.local.get("fts_initial_scan_complete");
      if (fts_initial_scan_complete) {
        const repaired = await getAttachmentRepairedAccounts();
        const accounts = await browser.accounts.list();
        const unrepaired = accounts.filter(a => a?.rootFolder && !repaired.has(a.id)).map(a => a.id);
        if (unrepaired.length > 0) {
          log(`[TMDBG FTS] Attachment flags not yet repaired for ${unrepaired.join(", ")}; starting a smart reindex`);
          _runSmartReindex(false).then((result) => {
            log(`[TMDBG FTS] Attachment flag repair smart reindex finished: ${JSON.stringify(result?.attachmentRepair || null)}`);
          }).catch((e) => {
            log(`[TMDBG FTS] Attachment flag repair smart reindex failed: ${e}`, "error");
          });
        }
      }
    } catch (e) {
      log(`[TMDBG FTS] Attachment flag repair check failed: ${e}`, "warn");
    }

    // One-time migration of existing chat history to memory FTS
    try {
      const { migrateExistingChatHistory } = await import("./memoryIndexer.js");
      const migrationResult = await migrateExistingChatHistory();
      if (migrationResult.migrated) {
        log(`[TMDBG FTS] Memory migration: ${migrationResult.sessions} sessions, ${migrationResult.indexed} turns`);
      } else {
        log(`[TMDBG FTS] Memory migration: already done or skipped`);
      }
    } catch (e) {
      log(`[TMDBG FTS] Memory migration failed (non-fatal): ${e}`, "warn");
    }
    
    _inited = true;
    log("[TMDBG FTS] FTS engine initialized successfully (native helper)");
    return ftsSearch;
  } catch (error) {
    log(`[TMDBG FTS] Failed to initialize native FTS: ${error.message}`, "error");
    throw error;
  }
}

// Reliable "is the native FTS helper installed?" signal for UI surfaces
// (toolbar badge / popup banner / settings CTA). Reads the availability tracked
// by initNativeFts() during startup. Returns null (unknown / not yet attempted),
// true (helper present), or false (helper missing).
export function getFtsHelperAvailable() {
  return nativeFtsSearch.getHostAvailability();
}

// Structured helper state for UI surfaces: unknown, available, missing, or
// unsupported (including the installed version and compatibility cutoff).
export function getFtsHelperStatus() {
  return nativeFtsSearch.getHostStatus();
}

// Force a fresh probe (bypasses the reconnect cooldown) so a just-installed
// helper is detected without restarting Thunderbird. Returns true if connected.
export async function recheckFtsHelperAvailable() {
  return nativeFtsSearch.recheckAvailability();
}

// Test isolation: forget the attached handler and the initialized state.
export function _resetFtsEngineForTests() {
  _runtimeMessageHandler = null;
  _inited = false;
}

// The owners a removeBatch reply names for every row it deleted, or null.
function _reportedRemovalOwners(result) {
  const owners = result?.removedFolderIds;
  if (!Array.isArray(owners) || result.removedOwnerless !== 0) return null;
  if (!owners.every(owner => typeof owner === "string" && owner.length > 0)) return null;
  return owners;
}

// Main FTS API exposed to the rest of the extension
export const ftsSearch = {
  async indexBatch(rows, membershipFenceToken = null) {
    log(`[TMDBG FTS] indexBatch called with ${rows.length} rows`);
    // A helper that receives each row with its folderId changes only that
    // owner's membership (it fills a NULL owner; a different stored owner
    // aborts the batch), so the write is attributed to the owners alone. Rows
    // sent in the legacy shape, or not known to be sent, change key ranges and
    // are attributed by key. The scope is resolved after the call. Every
    // attempted row key is recorded in the key ledger either way.
    const wire = { withFolderIds: false };
    const msgIds = rows.map(row => row?.msgId);
    return runFtsMembershipMutation(
      () => {
        // Decided inside the membership mutex: a batch read before its
        // account was removed is refused here, so it cannot land after the
        // removed-account purge (fts/removedAccountPurge.js).
        const liveRows = rows.filter(row => !isRemovedAccountKey(row?.msgId));
        if (liveRows.length === 0) return { count: 0 };
        return nativeFtsSearch.indexBatch(liveRows, wire);
      },
      membershipFenceToken,
      {
        folderIds: rows.map(row => row?.folderId),
        get msgIds() { return wire.withFolderIds ? [] : msgIds; },
        keys: msgIds,
      },
    );
  },

  async filterNewMessages(rows) {
    log(`[TMDBG FTS] filterNewMessages called with ${rows.length} rows`);
    return await nativeFtsSearch.filterNewMessages(rows);
  },

  async search(query, options = {}) {
    log(`[TMDBG FTS] search called (query len=${String(query ?? "").length})`);
    return await nativeFtsSearch.search(query, options);
  },

  async stats() {
    return await nativeFtsSearch.stats();
  },

  async clear(membershipFenceToken = null) {
    log("[TMDBG FTS] Clearing FTS index");
    return runFtsMembershipMutation(
      () => nativeFtsSearch.clear(),
      membershipFenceToken,
      "*",
    );
  },

  // Alias for clear (used by old code)
  async clearIndex() {
    return await this.clear();
  },

  async optimize() {
    log("[TMDBG FTS] Running FTS optimize");
    return await nativeFtsSearch.optimize();
  },

  async removeBatch(ids, membershipFenceToken = null) {
    log(`[TMDBG FTS] removeBatch called with ${ids.length} IDs`);
    // A helper that reports the owners of the rows it deleted changed only
    // those folders. A reply that cannot vouch for every deleted row's owner
    // (no or malformed owners, any ownerless row) and a failed or lost call
    // are attributed by key range. The scope is resolved after the call;
    // every attempted key is recorded in the key ledger either way.
    const reply = { owners: null };
    return runFtsMembershipMutation(
      async () => {
        const result = await nativeFtsSearch.removeBatch(ids);
        reply.owners = _reportedRemovalOwners(result);
        return result;
      },
      membershipFenceToken,
      {
        get folderIds() { return reply.owners || []; },
        get msgIds() { return reply.owners ? [] : ids; },
        keys: ids,
      },
    );
  },

  async getMessageByMsgId(msgId) {
    return await nativeFtsSearch.getMessageByMsgId(msgId);
  },

  async readSources(params) {
    return await nativeFtsSearch.readSources(params);
  },

  async getAttachmentFlags(msgIds) {
    return await nativeFtsSearch.getAttachmentFlags(msgIds);
  },

  async queryByDateRange(from, to, limit = 1000) {
    return await nativeFtsSearch.queryByDateRange(from, to, limit);
  },

  // Generic msgId key-range RPCs (ADR-021). Count/list
  // have older history; fingerprintMsgIdRange requires helper >= 0.11.0, so
  // callers must feature-detect the complete reconciliation surface.
  async countMsgIdRange(startKey, endKey) {
    return await nativeFtsSearch.countMsgIdRange(startKey, endKey);
  },

  async fingerprintMsgIdRange(startKey, endKey) {
    return await nativeFtsSearch.fingerprintMsgIdRange(startKey, endKey);
  },

  async listMsgIdRange(startKey, endKey, afterKey, limit) {
    return await nativeFtsSearch.listMsgIdRange(startKey, endKey, afterKey, limit);
  },

  supportsFolderMembership() {
    return nativeFtsSearch.supportsFolderMembership();
  },

  supportsFolderMembershipSummary() {
    return nativeFtsSearch.supportsFolderMembershipSummary();
  },

  getConnectionGeneration() {
    return nativeFtsSearch.getConnectionGeneration();
  },

  addConnectionListener(listener) {
    return nativeFtsSearch.addConnectionListener(listener);
  },

  async listFolderMembership(folderId, afterMsgId, limit) {
    return await nativeFtsSearch.listFolderMembership(folderId, afterMsgId, limit);
  },

  async listFolderMembershipState(afterMsgId, limit) {
    return await nativeFtsSearch.listFolderMembershipState(afterMsgId, limit);
  },

  async folderMembershipSummary(folderIds, trustedAccountIds) {
    return await nativeFtsSearch.folderMembershipSummary(folderIds, trustedAccountIds);
  },

  // Native assignment only fills a NULL owner with the named one, so it is
  // attributed to the named owners alone (and to its keys in the key ledger).
  async assignFolderMembershipBatch(assignments, membershipFenceToken = null) {
    return runFtsMembershipMutation(
      () => nativeFtsSearch.assignFolderMembershipBatch(assignments),
      membershipFenceToken,
      {
        folderIds: assignments.map(assignment => assignment?.folderId),
        keys: assignments.map(assignment => assignment?.msgId),
      },
    );
  },

  async debugSample() {
    return await nativeFtsSearch.debugSample();
  },

  async ping() {
    // Simple connectivity test - stats is a lightweight operation
    try {
      await nativeFtsSearch.stats();
      return { ok: true };
    } catch (e) {
      throw new Error(`Native FTS ping failed: ${e.message}`);
    }
  },

  // Checkpoint methods (stored in browser.storage.local, not in DB)
  async clearCheckpoints() {
    log("[TMDBG FTS] Clearing checkpoints");
    // Only the keys are listed: nothing else stored (the prompts among it) is read here.
    const checkpointKeys = (await browser.storage.local.getKeys()).filter(k => k.startsWith("fts_ckp:"));
    if (checkpointKeys.length === 0) {
      log(`[TMDBG FTS] No checkpoint keys found to clear`);
      return { ok: true, clearedKeys: 0 };
    }
    await browser.storage.local.remove(checkpointKeys);
    log(`[TMDBG FTS] Cleared ${checkpointKeys.length} checkpoint keys: ${checkpointKeys.join(', ')}`);
    return { ok: true, clearedKeys: checkpointKeys.length };
  },

  async debugCheckpoints() {
    const checkpointKeys = (await browser.storage.local.getKeys()).filter(k => k.startsWith("fts_ckp:"));
    const checkpointData = checkpointKeys.length > 0 ? await browser.storage.local.get(checkpointKeys) : {};
    return { checkpointKeys: checkpointKeys.length, data: checkpointData };
  }
};

// Memory API exposed to the rest of the extension (separate from email FTS)
export const memorySearch = {
  async indexBatch(rows) {
    log(`[TMDBG Memory] indexBatch called with ${rows.length} rows`);
    return await nativeMemorySearch.indexBatch(rows);
  },

  async search(query, options = {}) {
    const { ids, from, to, limit, ignoreDate, previewChars, marks } = options;
    log(`[TMDBG Memory] search called (query len=${String(query ?? "").length}) from=${from || '-'} to=${to || '-'}`);
    return await nativeMemorySearch.search(query, { ids, from, to, limit, ignoreDate, previewChars, marks });
  },

  async stats() {
    return await nativeMemorySearch.stats();
  },

  async clear() {
    log("[TMDBG Memory] Clearing memory index");
    return await nativeMemorySearch.clear();
  },

  async trim() {
    log("[TMDBG Memory] Applying the memory size limit");
    return await nativeMemorySearch.trim();
  },

  async removeBatch(ids) {
    log(`[TMDBG Memory] removeBatch called with ${ids.length} IDs`);
    return await nativeMemorySearch.removeBatch(ids);
  },

  async debugSample() {
    return await nativeMemorySearch.debugSample();
  },

  async read(timestampMs, toleranceMs = 600000) {
    log(`[TMDBG Memory] read called: timestamp=${timestampMs} tolerance=${toleranceMs}`);
    return await nativeMemorySearch.read(timestampMs, toleranceMs);
  },

  async ping() {
    // Simple connectivity test
    try {
      await nativeMemorySearch.stats();
      return { ok: true };
    } catch (e) {
      throw new Error(`Native memory DB ping failed: ${e.message}`);
    }
  },
};
