/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/*
 * TabMail Stale Row Filter Experiment
 * 
 * Workaround for Thunderbird unified inbox bug that causes "stale" rows to appear.
 * These rows have empty subject/correspondent and date showing Unix epoch.
 * 
 * CSS hides these rows visually. This experiment:
 * 1. Scans for stale rows and marks them read + attempts delete
 * 2. On selection change, if on stale row → moves to previous message
 * 
 * Uses unique variable names with _SRF suffix to avoid collisions.
 */

// Diagnostic console.log output, off in shipped builds; failures use console.warn and stay visible.
// `var` makes the flag a property of the experiment global, so it can be switched on there.
var STALE_ROW_FILTER_DEBUG = false;
function staleRowFilterDebugLog(...args) { if (STALE_ROW_FILTER_DEBUG) console.log(...args); }

const { ExtensionSupport: ExtensionSupport_SRF } = ChromeUtils.importESModule(
  "resource:///modules/ExtensionSupport.sys.mjs"
);
const { ExtensionCommon: ExtensionCommon_SRF } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionCommon.sys.mjs"
);

var Services_SRF = globalThis.Services;

const LOG_PREFIX_SRF = "[StaleRowFilter]";

function srfLog(...args) {
  try {
    staleRowFilterDebugLog(LOG_PREFIX_SRF, ...args);
  } catch (_) {}
}

// Failures stay visible in shipped builds.
function srfWarn(...args) {
  try {
    console.warn(LOG_PREFIX_SRF, ...args);
  } catch (_) {}
}

// ═══════════════════════════════════════════════════════════════════════════
// CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════

const CONFIG_SRF = {
  scanDebounceMs: 100,
  maxLogs: 30,
};

let _logCount_SRF = 0;

// ═══════════════════════════════════════════════════════════════════════════
// MAIN CLASS
// ═══════════════════════════════════════════════════════════════════════════

var staleRowFilter = class extends ExtensionCommon_SRF.ExtensionAPI {
  constructor(extension) {
    super(extension);
    this._cleanups_SRF = new Set();
  }

  onShutdown(isAppShutdown) {
    srfLog("onShutdown() called, isAppShutdown:", isAppShutdown);
    try {
      for (const cleanup of this._cleanups_SRF) {
        cleanup();
        srfLog("✓ Cleanup completed via onShutdown");
      }
    } catch (e) {
      console.error(`${LOG_PREFIX_SRF} onShutdown cleanup failed:`, e);
    }
  }

  getAPI(context) {
    // ExtensionSupport can notify an already-open messenger window before it is ready.
    // Keep that one deferred setup owned by this API context and cancel it on unload.
    const pendingWindowLoads = new Map();
    function cancelWindowLoad(win) {
      const pending = pendingWindowLoads.get(win);
      if (!pending) return;
      pendingWindowLoads.delete(win);
      win.removeEventListener("load", pending.onLoad);
      win.removeEventListener("unload", pending.onUnload);
    }
    function setupWhenWindowLoads(win, setup) {
      if (pendingWindowLoads.has(win)) return;
      const pending = {
        onLoad() {
          if (pendingWindowLoads.get(win) !== pending) return;
          cancelWindowLoad(win);
          setup(win);
        },
        onUnload() { cancelWindowLoad(win); },
      };
      pendingWindowLoads.set(win, pending);
      win.addEventListener("load", pending.onLoad, { once: true });
      win.addEventListener("unload", pending.onUnload, { once: true });
    }
    function cancelWindowLoads() {
      for (const win of pendingWindowLoads.keys()) cancelWindowLoad(win);
      cancelTabLoads();
    }

    // A main window opened after start-up reaches the window listener before its first 3-pane
    // tab's about:3pane has loaded: Thunderbird opens that tab during the window's load, and the
    // tab loads after it (thunderbird#488). A window's set-up runs again once that document has
    // loaded, waiting as Thunderbird itself does: the tab browser's capturing load event, skipping
    // a nested message browser's load. Each experiment that sets up about:3pane has its own copy
    // of this wait, kept identical (ADR-015b: experiments share no module state).
    const pendingTabLoads = new Map();
    function cancelTabLoads() {
      for (const cancel of [...pendingTabLoads.values()]) cancel();
    }
    function whenThreadPaneLoaded(win, setup) {
      const browser = win.document?.getElementById?.("tabmail")?.currentTabInfo?.chromeBrowser;
      if (!browser?.addEventListener || pendingTabLoads.has(win)) return;
      const doc = browser.contentDocument;
      const tree = doc?.getElementById?.("threadTree") || doc?.querySelector?.("mail-message-list")?.shadowRoot?.getElementById("threadTree");
      if (doc?.readyState === "complete" && tree) return;
      const cancel = () => {
        browser.removeEventListener("load", onLoad, true);
        win.removeEventListener("unload", cancel);
        pendingTabLoads.delete(win);
      };
      const onLoad = (event) => {
        if (event.target !== browser.contentDocument) return;
        cancel();
        setup(win);
      };
      pendingTabLoads.set(win, cancel);
      browser.addEventListener("load", onLoad, true);
      win.addEventListener("unload", cancel);
    }

    const self = this;
    let isInitialized_SRF = false;
    let _didCleanup_SRF = false;
    let lifecycleGeneration_SRF = 0;
    let _windowListenerRegistered_SRF = false;
    const ownedDocuments_SRF = new Map();
    const tabListeners_SRF = new Map();

    const listenerId_SRF = `${context.extension.id}-staleRowFilter-windows`;

    // ═══════════════════════════════════════════════════════════════════════
    // HELPERS
    // ═══════════════════════════════════════════════════════════════════════

    function findDBView_SRF(win) {
      if (win.gDBView) return win.gDBView;
      if (win.gFolderDisplay?.view?.dbView) return win.gFolderDisplay.view.dbView;

      let contentWin = null;
      try {
        const tabmail = win.document.getElementById("tabmail");
        contentWin = tabmail?.currentAbout3Pane ||
                     tabmail?.currentTabInfo?.chromeBrowser?.contentWindow ||
                     tabmail?.currentTabInfo?.browser?.contentWindow;
      } catch (_) {}

      if (contentWin) {
        if (contentWin.gDBView) return contentWin.gDBView;
        if (contentWin.gFolderDisplay?.view?.dbView) return contentWin.gFolderDisplay.view.dbView;
      }

      return null;
    }

    function getCurrentContentWin_SRF(win) {
      try {
        const tabmail = win?.document?.getElementById?.("tabmail");
        return tabmail?.currentAbout3Pane || 
               tabmail?.currentTabInfo?.chromeBrowser?.contentWindow || 
               tabmail?.currentTabInfo?.browser?.contentWindow || 
               null;
      } catch (_) {
        return null;
      }
    }

    function getContentDoc_SRF(win) {
      const contentWin = getCurrentContentWin_SRF(win);
      return contentWin?.document || win.document;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // STALE ROW DETECTION
    // ═══════════════════════════════════════════════════════════════════════

    function isStaleRow_SRF(row) {
      if (!row) return false;
      try {
        const subjectCell = row.querySelector('[data-column-name="subjectcol"]');
        // Cards view has no column cells — bail out (not a stale row, just different DOM)
        if (!subjectCell) return false;
        const subjectTitle = subjectCell.getAttribute("title") || "";

        const correspondentCell = row.querySelector('[data-column-name="correspondentcol"]');
        const correspondentTitle = correspondentCell?.getAttribute("title") || "";

        const senderCell = row.querySelector('[data-column-name="sendercol"]');
        const senderTitle = senderCell?.getAttribute("title") || "";

        return subjectTitle === "" && correspondentTitle === "" && senderTitle === "";
      } catch (_) {
        return false;
      }
    }

    function getRowIndex_SRF(row) {
      if (!row?.id) return -1;
      const match = /threadTree-row(\d+)/.exec(row.id);
      return match ? parseInt(match[1], 10) : -1;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // HEADER-LEVEL STALE VALIDATION
    // ═══════════════════════════════════════════════════════════════════════

    function isStaleHeader_SRF(hdr) {
      if (!hdr) return false;
      try {
        // A truly stale message has empty subject, empty author, AND epoch date.
        // New messages being rendered may have empty DOM titles temporarily,
        // but their nsIMsgDBHdr will always have real data.
        const subject = (hdr.mime2DecodedSubject || hdr.subject || "").trim();
        const author = (hdr.mime2DecodedAuthor || hdr.author || "").trim();
        const date = hdr.date || 0; // PRTime: microseconds since epoch

        if (subject !== "" || author !== "") return false;

        // Stale rows have date at or very near epoch. Real messages won't.
        // 60 000 000 µs = 60 seconds from epoch — generous threshold.
        if (date > 60000000) return false;

        return true;
      } catch (_) {
        return false;
      }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // ACTIONS: MARK READ + DELETE
    // ═══════════════════════════════════════════════════════════════════════

    function markStaleMessageReadAndDelete_SRF(win, view, rowIndex) {
      try {
        let hdr = null;
        try { hdr = view?.getMsgHdrAt?.(rowIndex); } catch (_) {}
        if (!hdr) try { hdr = view?.getMessageHdrAt?.(rowIndex); } catch (_) {}
        if (!hdr) return;

        // Verify the message is truly stale via its DB header, not just DOM state.
        // This prevents false positives on new messages whose DOM hasn't rendered yet.
        if (!isStaleHeader_SRF(hdr)) return;

        const messageId = hdr.messageId || "";
        
        // Mark as read if unread
        try {
          if (!hdr.isRead) {
            hdr.markRead(true);
            if (_logCount_SRF < CONFIG_SRF.maxLogs) {
              _logCount_SRF++;
              srfLog(`Marked stale message as read: row=${rowIndex} mid=${messageId.substring(0, 30)}`);
            }
          }
        } catch (eRead) {
          srfWarn(`Failed to mark read: ${eRead}`);
        }

        // Attempt delete
        try {
          const folder = hdr.folder;
          if (folder) {
            const msgArray = Cc["@mozilla.org/array;1"]?.createInstance?.(Ci.nsIMutableArray);
            if (msgArray) {
              msgArray.appendElement(hdr);
              folder.deleteMessages(msgArray, null, false, false, null, false);
              if (_logCount_SRF < CONFIG_SRF.maxLogs) {
                _logCount_SRF++;
                srfLog(`Deleted stale message: row=${rowIndex} mid=${messageId.substring(0, 30)}`);
              }
            }
          }
        } catch (eDelete) {
          srfWarn(`Failed to delete stale message: ${eDelete}`);
        }
      } catch (e) {
        srfWarn(`markStaleMessageReadAndDelete error: ${e}`);
      }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // SCAN ROWS
    // ═══════════════════════════════════════════════════════════════════════

    function scanAndProcessStaleRows_SRF(win) {
      try {
        const doc = getContentDoc_SRF(win);
        const tree = doc?.getElementById("threadTree");
        if (!tree) return;

        const view = findDBView_SRF(win);
        if (!view) return;

        const rows = tree.querySelectorAll('[id^="threadTree-row"]');
        
        for (const row of rows) {
          if (isStaleRow_SRF(row)) {
            const idx = getRowIndex_SRF(row);
            if (idx >= 0) {
              markStaleMessageReadAndDelete_SRF(win, view, idx);
            }
          }
        }
      } catch (e) {
        srfWarn(`scanAndProcessStaleRows error: ${e}`);
      }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // SELECTION CHANGE HANDLER
    // ═══════════════════════════════════════════════════════════════════════

    function handleSelectionChange_SRF(win) {
      try {
        const doc = getContentDoc_SRF(win);
        const tree = doc?.getElementById("threadTree");
        if (!tree) return;

        // Find currently selected row
        const selectedRow = tree.querySelector('[id^="threadTree-row"].selected, [id^="threadTree-row"][aria-selected="true"]');
        if (!selectedRow) return;

        if (isStaleRow_SRF(selectedRow)) {
          const currentIdx = getRowIndex_SRF(selectedRow);
          if (_logCount_SRF < CONFIG_SRF.maxLogs) {
            _logCount_SRF++;
            srfLog(`Selection landed on stale row ${currentIdx}, moving to previous`);
          }

          // Move to previous row
          const view = findDBView_SRF(win);
          if (view?.selection && currentIdx > 0) {
            // Find previous non-stale row
            for (let i = currentIdx - 1; i >= 0; i--) {
              const prevRow = doc.getElementById(`threadTree-row${i}`);
              if (prevRow && !isStaleRow_SRF(prevRow)) {
                view.selection.select(i);
                return;
              }
            }
            // If all previous are stale, select row 0
            view.selection.select(0);
          } else if (tree.selectedIndex !== undefined && currentIdx > 0) {
            tree.selectedIndex = currentIdx - 1;
          }
        }
      } catch (e) {
        srfWarn(`handleSelectionChange error: ${e}`);
      }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // WINDOW SETUP
    // ═══════════════════════════════════════════════════════════════════════

    function setupWindow_SRF(win) {
      try {
        if (!win || _didCleanup_SRF) return;
        
        const doc = getContentDoc_SRF(win);
        const tree = doc?.getElementById("threadTree");
        if (!tree) return;
        const contentWin = getCurrentContentWin_SRF(win);
        for (const [oldDoc, owned] of ownedDocuments_SRF) {
          if (oldDoc !== doc && owned.contentWin === contentWin) {
            teardownDocument_SRF(oldDoc, contentWin);
          }
        }
        if (!ownedDocuments_SRF.has(doc)) {
          const unloadTarget = contentWin || win;
          const onUnload = () => teardownDocument_SRF(doc, contentWin);
          unloadTarget.addEventListener?.("unload", onUnload);
          ownedDocuments_SRF.set(doc, { win, contentWin, unloadTarget, onUnload });
        }
        const tabContainer = win.document?.getElementById?.("tabmail")?.tabContainer;
        if (tabContainer && !tabListeners_SRF.has(win)) {
          const onTabSelect = () => setupWindow_SRF(win);
          const onWindowUnload = () => {
            tabContainer.removeEventListener("TabSelect", onTabSelect);
            win.removeEventListener("unload", onWindowUnload);
            tabListeners_SRF.delete(win);
            for (const [ownedDoc, owned] of ownedDocuments_SRF) {
              if (owned.win === win) teardownDocument_SRF(ownedDoc, owned.contentWin);
            }
          };
          tabContainer.addEventListener("TabSelect", onTabSelect);
          win.addEventListener("unload", onWindowUnload);
          tabListeners_SRF.set(win, { tabContainer, onTabSelect, onWindowUnload });
        }

        // Initial scan
        scanAndProcessStaleRows_SRF(win);

        // MutationObserver for DOM changes
        // Uses leading + trailing pattern: scan immediately, then also after debounce settles
        if (!doc.__tmSRF_MO) {
          doc.__tmSRF_trailingTimer = null;
          doc.__tmSRF_lastScanTime = 0;
          
          const mo = new doc.defaultView.MutationObserver(() => {
            const now = Date.now();
            
            // Leading: scan immediately if enough time has passed since last scan
            if (now - (doc.__tmSRF_lastScanTime || 0) > CONFIG_SRF.scanDebounceMs) {
              doc.__tmSRF_lastScanTime = now;
              scanAndProcessStaleRows_SRF(win);
            }
            
            // Trailing: always (re)schedule a scan after debounce period
            if (doc.__tmSRF_trailingTimer) doc.defaultView.clearTimeout(doc.__tmSRF_trailingTimer);
            doc.__tmSRF_trailingTimer = doc.defaultView.setTimeout(() => {
              doc.__tmSRF_lastScanTime = Date.now();
              scanAndProcessStaleRows_SRF(win);
              doc.__tmSRF_trailingTimer = null;
            }, CONFIG_SRF.scanDebounceMs);
          });
          
          mo.observe(tree, { childList: true, subtree: true });
          doc.__tmSRF_MO = mo;
        }

        // Selection change listener
        if (!tree.__tmSRF_selectHandler) {
          tree.__tmSRF_selectHandler = () => {
            // Small delay to let TB finish updating selection state
            if (doc.__tmSRF_selectTimer) doc.defaultView.clearTimeout(doc.__tmSRF_selectTimer);
            const scheduledGeneration = lifecycleGeneration_SRF;
            doc.__tmSRF_selectTimer = doc.defaultView.setTimeout(() => {
              if (_didCleanup_SRF || scheduledGeneration !== lifecycleGeneration_SRF) return;
              doc.__tmSRF_selectTimer = null;
              handleSelectionChange_SRF(win);
            }, 10);
          };
          tree.addEventListener("select", tree.__tmSRF_selectHandler);
        }

        // Also listen for folder changes to re-setup
        if (contentWin && !contentWin.__tmSRF_folderHandler) {
          contentWin.__tmSRF_folderHandler = () => {
            if (doc.__tmSRF_folderTimer) doc.defaultView.clearTimeout(doc.__tmSRF_folderTimer);
            const scheduledGeneration = lifecycleGeneration_SRF;
            doc.__tmSRF_folderTimer = doc.defaultView.setTimeout(() => {
              if (_didCleanup_SRF || scheduledGeneration !== lifecycleGeneration_SRF) return;
              doc.__tmSRF_folderTimer = null;
              setupWindow_SRF(win);
            }, 50);
          };
          contentWin.addEventListener("folderURIChanged", contentWin.__tmSRF_folderHandler);
        }

        srfLog("Window setup complete");
      } catch (e) {
        srfWarn(`setupWindow error: ${e}`);
      }
    }

    function teardownDocument_SRF(doc, contentWin) {
      try {
        const owned = ownedDocuments_SRF.get(doc);
        if (owned) {
          owned.unloadTarget.removeEventListener?.("unload", owned.onUnload);
          ownedDocuments_SRF.delete(doc);
        }
        
        if (doc?.__tmSRF_MO) {
          doc.__tmSRF_MO.disconnect();
          delete doc.__tmSRF_MO;
        }
        if (doc?.__tmSRF_trailingTimer) {
          try { doc.defaultView.clearTimeout(doc.__tmSRF_trailingTimer); } catch (_) {}
          delete doc.__tmSRF_trailingTimer;
        }
        for (const timer of ["__tmSRF_selectTimer", "__tmSRF_folderTimer"]) {
          if (doc?.[timer]) {
            try { doc.defaultView.clearTimeout(doc[timer]); } catch (_) {}
            delete doc[timer];
          }
        }
        if (doc?.__tmSRF_lastScanTime !== undefined) {
          delete doc.__tmSRF_lastScanTime;
        }
        
        const tree = doc?.getElementById("threadTree");
        if (tree?.__tmSRF_selectHandler) {
          tree.removeEventListener("select", tree.__tmSRF_selectHandler);
          delete tree.__tmSRF_selectHandler;
        }

        if (contentWin?.__tmSRF_folderHandler) {
          contentWin.removeEventListener("folderURIChanged", contentWin.__tmSRF_folderHandler);
          delete contentWin.__tmSRF_folderHandler;
        }
      } catch (e) {
        srfWarn(`teardownDocument error: ${e}`);
      }
    }

    function teardownWindow_SRF(win) {
      if (!win) return;
      teardownDocument_SRF(getContentDoc_SRF(win), getCurrentContentWin_SRF(win));
    }

    // ═══════════════════════════════════════════════════════════════════════
    // INIT / SHUTDOWN
    // ═══════════════════════════════════════════════════════════════════════

    const cleanup_SRF = () => {
      cancelWindowLoads();
      self._cleanups_SRF.delete(cleanup_SRF);
      if (_didCleanup_SRF) return;
      _didCleanup_SRF = true;
      lifecycleGeneration_SRF++;
      if (self._activeCleanup_SRF !== cleanup_SRF) return;
      self._activeCleanup_SRF = null;

      srfLog("cleanup() called");
      for (const [win, { tabContainer, onTabSelect, onWindowUnload }] of tabListeners_SRF) {
        try { tabContainer.removeEventListener("TabSelect", onTabSelect); } catch (_) {}
        try { win.removeEventListener("unload", onWindowUnload); } catch (_) {}
        tabListeners_SRF.delete(win);
      }
      for (const [doc, { contentWin }] of ownedDocuments_SRF) {
        teardownDocument_SRF(doc, contentWin);
      }
      
      try {
        if (Services_SRF?.wm) {
          const enumWin = Services_SRF.wm.getEnumerator("mail:3pane");
          while (enumWin.hasMoreElements()) {
            teardownWindow_SRF(enumWin.getNext());
          }
        }
      } catch (e) {
        srfWarn(`cleanup error: ${e}`);
      }

      try {
        if (_windowListenerRegistered_SRF) {
          ExtensionSupport_SRF.unregisterWindowListener(listenerId_SRF);
          _windowListenerRegistered_SRF = false;
        }
      } catch (_) {}

      isInitialized_SRF = false;
      srfLog("cleanup() complete");
    };

    return {
      staleRowFilter: {
        init() {
          srfLog("═══ init() called ═══");
          
          if (!Services_SRF?.wm) {
            srfWarn("Services.wm not available!");
            return;
          }
          
          if (isInitialized_SRF) {
            srfLog("Already initialized, skipping");
            return;
          }
          if (self._activeCleanup_SRF && self._activeCleanup_SRF !== cleanup_SRF) {
            self._activeCleanup_SRF();
          }
          self._activeCleanup_SRF = cleanup_SRF;
          
          isInitialized_SRF = true;
          _didCleanup_SRF = false;
          self._cleanups_SRF.add(cleanup_SRF);
          
          // Setup existing windows
          const enumWin = Services_SRF.wm.getEnumerator("mail:3pane");
          while (enumWin.hasMoreElements()) {
            const win = enumWin.getNext();
            if (win.document.readyState === "complete") {
              setupWindow_SRF(win);
            } else {
              setupWhenWindowLoads(win, setupWindow_SRF);
            }
          }
          
          // Register for new windows
          try {
            if (_windowListenerRegistered_SRF) {
              try { ExtensionSupport_SRF.unregisterWindowListener(listenerId_SRF); } catch (_) {}
            }
            
            ExtensionSupport_SRF.registerWindowListener(listenerId_SRF, {
              chromeURLs: ["chrome://messenger/content/messenger.xhtml"],
              onLoadWindow(win) {
                setupWindow_SRF(win);
                whenThreadPaneLoaded(win, setupWindow_SRF);
              },
            });
            _windowListenerRegistered_SRF = true;
          } catch (e) {
            srfWarn(`Failed to register window listener: ${e}`);
          }
          
          srfLog("✓ Initialization complete");
        },

        shutdown() {
          srfLog("shutdown() called");
          cleanup_SRF();
        },
      },
    };
  }
};
