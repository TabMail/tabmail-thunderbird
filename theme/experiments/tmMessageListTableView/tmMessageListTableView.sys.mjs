/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/*
 * TabMail Message List Table View Experiment
 *
 * Owns table-view DOM painting:
 *   - Sender/correspondent email stripping (shows only display name).
 *   - Row `--tag-color` painting based on `tm_*` keywords (Phase 1: reads
 *     native keywords; Phase 2 will repoint to an IDB-backed action map
 *     pushed by MV3).
 *   - `onUntaggedInboxMessages` event — fires during the recolor pass when
 *     inbox rows have no `tm_*` keyword, so MV3 can enqueue them for
 *     classification (coverage detection).
 *
 * Uses unique variable names with _MLTV suffix to avoid collisions with
 * other experiments.
 */

// Diagnostic console.log output, off in shipped builds; failures use console.warn and stay visible.
// `var` makes the flag a property of the experiment global, so it can be switched on there.
var TM_MESSAGE_LIST_TABLE_VIEW_DEBUG = false;
function tmMessageListTableViewDebugLog(...args) { if (TM_MESSAGE_LIST_TABLE_VIEW_DEBUG) console.log(...args); }

const { ExtensionSupport: ExtensionSupport_MLTV } = ChromeUtils.importESModule(
  "resource:///modules/ExtensionSupport.sys.mjs"
);
const { ExtensionCommon: ExtensionCommon_MLTV } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionCommon.sys.mjs"
);
const { MailServices: MailServices_MLTV } = ChromeUtils.importESModule(
  "resource:///modules/MailServices.sys.mjs"
);

var Services_MLTV = globalThis.Services;

const LOG_PREFIX_MLTV = "[TabMail MessageList TableView]";

tmMessageListTableViewDebugLog(`${LOG_PREFIX_MLTV} experiment parent script loaded.`);

// ═══════════════════════════════════════════════════════════════════════════
// CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════

const CONFIG_MLTV = {
  logPrefix: LOG_PREFIX_MLTV,
  className: "tm-table-sender-processed",
  maxLogs: 10,
  stripEmail: true,
  selfHealFallbackDelayMs: 0,
  // Columns to process
  columnSelectors: [
    '[data-column-name="correspondentcol"]',
    '[data-column-name="sendercol"]',
    '[data-column-name="recipientcol"]',
  ],
};

// TabMail action tag keys (order = paint priority — earliest wins on conflict).
// Mirrors tagSort's sort priority. Phase 2 will replace keyword lookup with an
// IDB-backed action map.
const TM_ACTION_TAG_KEY_PRIORITY_MLTV = ["tm_reply", "tm_none", "tm_archive", "tm_delete"];
// Keep collapsed-thread aggregation consistent with tmMessageListCardView.
const TM_ACTION_PRIORITY_MLTV = ["reply", "none", "archive", "delete"];

// Coverage detection rate limits.
const UNTAGGED_COVERAGE_CONFIG_MLTV = {
  enabled: true,
  logMax: 20,
};

// ═══════════════════════════════════════════════════════════════════════════
// MAIN CLASS
// ═══════════════════════════════════════════════════════════════════════════

var tmMessageListTableView = class extends ExtensionCommon_MLTV.ExtensionAPIPersistent {
  constructor(extension) {
    super(extension);
    this._tmCleanups_MLTV = new Set();
    this._untaggedSubscriptions_MLTV = new Set();
    this._messageManager_MLTV = null; // Convert native hdr → WE message ID
    this.PERSISTENT_EVENTS = {
      onUntaggedInboxMessages: ({ fire }) => this._registerUntaggedListener_MLTV(fire),
    };
  }

  _registerUntaggedListener_MLTV(fire) {
    const subscription = { fire };
    const listener = (_event, messages) => {
      try {
        Promise.resolve(subscription.fire.async(messages)).catch(error => {
          console.error(`${LOG_PREFIX_MLTV} untagged subscriber failed:`, error);
        });
      } catch (error) {
        console.error(`${LOG_PREFIX_MLTV} untagged subscriber failed:`, error);
      }
    };
    subscription.listener = listener;
    this._untaggedSubscriptions_MLTV.add(subscription);
    this.extension.on("onUntaggedInboxMessages", listener);
    return {
      unregister: () => {
        this.extension.off("onUntaggedInboxMessages", listener);
        this._untaggedSubscriptions_MLTV.delete(subscription);
      },
      convert: newFire => { subscription.fire = newFire; },
    };
  }

  onShutdown(isAppShutdown) {
    tmMessageListTableViewDebugLog(`${LOG_PREFIX_MLTV} onShutdown() called, isAppShutdown:`, isAppShutdown);
    try {
      for (const cleanup of this._tmCleanups_MLTV) {
        cleanup();
        tmMessageListTableViewDebugLog(`${LOG_PREFIX_MLTV} ✓ Cleanup completed via onShutdown`);
      }
      for (const subscription of this._untaggedSubscriptions_MLTV) {
        try { this.extension.off("onUntaggedInboxMessages", subscription.listener); } catch (_) {}
      }
      this._untaggedSubscriptions_MLTV.clear();
    } catch (e) {
      console.error(`${LOG_PREFIX_MLTV} onShutdown cleanup failed:`, e);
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
    let windowListenerId_MLTV = null;
    let isInitialized_MLTV = false;
    let _untaggedCoverageLogCount_MLTV = 0;

    self._messageManager_MLTV = context.extension.messageManager;

    /**
     * Strip email address from sender text, leaving only the name.
     * "John Doe <john@example.com>" -> "John Doe"
     * "john@example.com" -> "john@example.com" (no name, keep email)
     */
    function stripEmailFromText_MLTV(text) {
      if (!text) return text;
      const trimmed = text.trim();
      // Match "Name <email>" pattern
      const match = trimmed.match(/^([^<]+)\s*<[^>]+>\s*$/);
      if (match && match[1]) {
        return match[1].trim();
      }
      return trimmed;
    }

    function enumerateContentDocs_MLTV(win) {
      const docs = [];
      try {
        const tabmail = win.document.getElementById("tabmail");
        const about3Pane = tabmail?.currentAbout3Pane || tabmail?.currentTabInfo?.chromeBrowser?.contentWindow || null;
        if (about3Pane?.document) docs.push(about3Pane.document);
        const numTabs = tabmail?.tabInfo?.length || 0;
        for (let i = 0; i < numTabs; i++) {
          try {
            const info = tabmail.tabInfo[i];
            const cw = info?.chromeBrowser?.contentWindow || info?.browser?.contentWindow || null;
            if (cw?.document && !docs.includes(cw.document)) docs.push(cw.document);
          } catch (_) {}
        }
      } catch (_) {}
      return docs;
    }

    function getCurrentContentWin_MLTV(win) {
      try {
        const tabmail = win?.document?.getElementById?.("tabmail");
        return tabmail?.currentAbout3Pane || tabmail?.currentTabInfo?.chromeBrowser?.contentWindow || tabmail?.currentTabInfo?.browser?.contentWindow || null;
      } catch (_) {
        return null;
      }
    }

    function isTableView_MLTV(doc) {
      // Table view doesn't have thread-card elements
      const hasCards = doc.querySelector('[is="thread-card"]');
      const hasTree = doc.getElementById("threadTree");
      return hasTree && !hasCards;
    }

    /**
     * Process a single table cell - strip email from text content
     */
    function processTableCell_MLTV(cell) {
      if (!cell) return;
      const rawText = cell.textContent || "";
      if (!rawText.includes("<") || !rawText.includes(">")) return; // No email pattern
      
      const nameOnly = stripEmailFromText_MLTV(rawText);
      if (nameOnly && nameOnly !== rawText) {
        cell.textContent = nameOnly;
      }
      // Also update title attribute if present
      const rawTitle = cell.getAttribute?.("title") || "";
      if (rawTitle && rawTitle.includes("<") && rawTitle.includes(">")) {
        const titleNameOnly = stripEmailFromText_MLTV(rawTitle);
        if (titleNameOnly && titleNameOnly !== rawTitle) {
          try { cell.setAttribute("title", titleNameOnly); } catch (_) {}
        }
      }
    }

    /**
     * Process all sender/correspondent cells in a row
     */
    function processTableRow_MLTV(row) {
      if (!row) return;
      for (const selector of CONFIG_MLTV.columnSelectors) {
        try {
          const cell = row.querySelector(selector);
          if (cell) processTableCell_MLTV(cell);
        } catch (_) {}
      }
    }

    /**
     * Paint one currently-rendered row from the authoritative mork property.
     * This leaf is shared by fillRow and the insertion-time self-heal so both
     * paths converge on exactly the same visible end state.
     */
    function paintRenderedTableRow_MLTV(row) {
      if (!row) return;
      try {
        const view = row.view || null;
        const rowIndex = Number.isInteger(row._index) ? row._index : -1;
        let hdr = null;
        if (view && rowIndex >= 0) {
          try { hdr = view.getMsgHdrAt?.(rowIndex); } catch (_) {}
          if (!hdr) try { hdr = view.getMessageHdrAt?.(rowIndex); } catch (_) {}
        }

        if (!hdr) return;

        const action = _aggregateActionForThread_MLTV(view, rowIndex, hdr);
        _paintRowForAction_MLTV(row, action);

        // Coverage detection: if this is an inbox row with no action, fire the
        // event so MV3 can enqueue it for classification.
        if (!action && UNTAGGED_COVERAGE_CONFIG_MLTV.enabled && self._untaggedSubscriptions_MLTV.size) {
          try {
            const folder = hdr.folder;
            if (folder && _isInboxOrUnifiedInboxFolder_MLTV(folder)) {
              _fireUntaggedMessage_MLTV(hdr, rowIndex, folder.URI || "");
            }
          } catch (_) {}
        }
      } catch (_) {}
    }

    function repaintRenderedTableRows_MLTV(doc) {
      if (!doc || !isTableView_MLTV(doc)) return;
      const tree = doc.getElementById("threadTree");
      if (!tree) return;
      const rows = tree.querySelectorAll('tr[is="thread-row"], [id^="threadTree-row"]');
      for (const row of rows) {
        paintRenderedTableRow_MLTV(row);
      }
    }

    /**
     * Process all visible rows in the table
     */
    function processAllTableRows_MLTV(doc) {
      if (!doc) return;
      if (!isTableView_MLTV(doc)) return;
      
      const tree = doc.getElementById("threadTree");
      if (!tree) return;
      
      const rows = tree.querySelectorAll('tr[is="thread-row"], [id^="threadTree-row"]');
      for (const row of rows) {
        processTableRow_MLTV(row);
      }
      repaintRenderedTableRows_MLTV(doc);
    }

    let logCount_MLTV = 0;

    /**
     * Patch the ThreadRow custom element to strip emails on render
     */
    function patchThreadRowPrototype_MLTV(doc) {
      try {
        if (!doc?.defaultView) return false;
        const win = doc.defaultView;
        
        const customElementsRegistry = win.customElements;
        if (!customElementsRegistry) return false;

        // Try to get the ThreadRow class
        let ThreadRow = customElementsRegistry.get?.("thread-row");

        if (!ThreadRow) {
          // Try to find an existing thread-row element and get its constructor
          const existingRow = doc.querySelector?.('[is="thread-row"]');
          if (existingRow) {
            ThreadRow = existingRow.constructor;
          }
        }

        if (!ThreadRow) {
          return false;
        }

        const proto = ThreadRow.prototype;

        // Check for fillRow method
        if (typeof proto.fillRow !== "function") {
          if (logCount_MLTV < CONFIG_MLTV.maxLogs) {
            logCount_MLTV++;
            console.warn(`${LOG_PREFIX_MLTV} ThreadRow.fillRow not found, listing properties:`,
              Object.getOwnPropertyNames(proto).slice(0, 15));
          }
          return false;
        }

        // Stash the PRISTINE TB fillRow exactly once. On hot-reload the OLD
        // module's wrapper is still installed at proto.fillRow; capturing
        // from there builds a stack of wrappers, each closed over a dead
        // module's state. Snapshot the pristine on first patch so all
        // subsequent patches re-wrap the same baseline.
        if (typeof ThreadRow.__tmTableSenderOrigFillRow !== "function") {
          ThreadRow.__tmTableSenderOrigFillRow = proto.fillRow;
        }
        const origFillRow = ThreadRow.__tmTableSenderOrigFillRow;

        // Identity check: is the wrapper currently on the prototype OUR
        // wrapper from THIS module run? Tag with a closure-unique reference
        // (`processTableRow_MLTV` is defined inside getAPI(), so each module
        // instance has a distinct value). If the current wrapper is from a
        // previous module (e.g., onShutdown didn't restore the prototype
        // before reload), replace it — that wrapper would close over a dead
        // module's state and emit events into a dead extension context.
        if (proto.fillRow?.__tmTableOwner === processTableRow_MLTV) {
          return true; // already our exact wrapper
        }

        const newFillRow = function(...origArgs) {
          origFillRow.apply(this, origArgs);

          if (CONFIG_MLTV.stripEmail) {
            try {
              processTableRow_MLTV(this);
            } catch (_) {}
          }

          // Paint from cache. Uses own-properties `this.view` and `this._index`
          // which TB 145's ThreadRow sets before/during fillRow.
          try {
            paintRenderedTableRow_MLTV(this);
          } catch (_) {}
        };
        newFillRow.__tmTableOwner = processTableRow_MLTV;
        proto.fillRow = newFillRow;

        ThreadRow.__tmTableSenderPatched = true;
        tmMessageListTableViewDebugLog(`${LOG_PREFIX_MLTV} ✓ ThreadRow.fillRow patched for sender stripping and action paint`);
        return true;
      } catch (e) {
        console.error(`${LOG_PREFIX_MLTV} patchThreadRowPrototype failed:`, e);
        return false;
      }
    }

    function unpatchThreadRowPrototype_MLTV(doc) {
      try {
        if (!doc?.defaultView) return;
        const win = doc.defaultView;
        let ThreadRow = win.customElements?.get?.("thread-row");
        if (!ThreadRow) {
          const existingRow = doc.querySelector?.('[is="thread-row"]');
          if (existingRow) ThreadRow = existingRow.constructor;
        }
        if (!ThreadRow) return;
        if (ThreadRow.prototype.fillRow?.__tmTableOwner !== processTableRow_MLTV) {
          return;
        }
        // Restore pristine fillRow so a future patch re-wraps the same
        // baseline rather than stacking on this module's wrapper. The
        // origFillRow stash stays on the constructor (class-static) so the
        // next module instance can still find it.
        if (typeof ThreadRow.__tmTableSenderOrigFillRow === "function") {
          try {
            ThreadRow.prototype.fillRow = ThreadRow.__tmTableSenderOrigFillRow;
          } catch (_) {}
        }
        delete ThreadRow.__tmTableSenderPatched;
        tmMessageListTableViewDebugLog(`${LOG_PREFIX_MLTV} ThreadRow prototype unpatched (fillRow restored)`);
      } catch (e) {
        console.error(`${LOG_PREFIX_MLTV} unpatchThreadRowPrototype failed:`, e);
      }
    }

    /**
     * Attach MutationObserver to catch table row updates
     */
    function cancelScheduledTableRepaint_MLTV(doc, ownerOnly = true) {
      try {
        const pending = doc?.__tmTableActionPaintFrame_MLTV;
        if (!pending) return;
        if (ownerOnly && pending.owner !== processTableRow_MLTV) return;
        try { pending.cancel?.(pending.id); } catch (_) {}
        if (doc.__tmTableActionPaintFrame_MLTV === pending) {
          delete doc.__tmTableActionPaintFrame_MLTV;
        }
      } catch (_) {}
    }

    function scheduleRenderedTableRepaint_MLTV(doc) {
      try {
        if (!doc?.defaultView) return;
        const existing = doc.__tmTableActionPaintFrame_MLTV;
        if (existing?.owner === processTableRow_MLTV) return;
        if (existing) cancelScheduledTableRepaint_MLTV(doc, false);

        const contentWin = doc.defaultView;
        const pending = {
          owner: processTableRow_MLTV,
          id: null,
          cancel: null,
        };
        const run = () => {
          if (doc.__tmTableActionPaintFrame_MLTV !== pending) return;
          delete doc.__tmTableActionPaintFrame_MLTV;
          repaintRenderedTableRows_MLTV(doc);
        };

        if (typeof contentWin.requestAnimationFrame === "function") {
          pending.cancel = id => contentWin.cancelAnimationFrame?.(id);
          pending.id = contentWin.requestAnimationFrame(run);
        } else if (typeof contentWin.setTimeout === "function") {
          pending.cancel = id => contentWin.clearTimeout?.(id);
          pending.id = contentWin.setTimeout(run, CONFIG_MLTV.selfHealFallbackDelayMs);
        } else {
          return;
        }
        doc.__tmTableActionPaintFrame_MLTV = pending;
      } catch (_) {}
    }

    function attachTableObserver_MLTV(doc) {
      try {
        if (!doc) return;
        if (doc.__tmTableSenderMO_MLTV?.__tmTableOwner === processTableRow_MLTV) {
          return; // Already attached by this exact module instance.
        }
        if (doc.__tmTableSenderMO_MLTV) {
          try { doc.__tmTableSenderMO_MLTV.disconnect(); } catch (_) {}
          delete doc.__tmTableSenderMO_MLTV;
        }
        // A previous hot-reloaded module may have left a queued frame behind.
        cancelScheduledTableRepaint_MLTV(doc, false);
        
        const tree = doc.getElementById("threadTree");
        if (!tree) return;
        
        const mo = new doc.defaultView.MutationObserver((muts) => {
          try {
            for (const m of muts) {
              // Process added/modified rows
              const targets = [];
              if (m.target) targets.push(m.target);
              for (const n of m.addedNodes || []) {
                if (n.nodeType === 1) targets.push(n);
              }
              
              for (const node of targets) {
                // Find the row element
                const row = node.matches?.('[is="thread-row"], [id^="threadTree-row"]') 
                  ? node 
                  : node.closest?.('[is="thread-row"], [id^="threadTree-row"]');
                if (row) {
                  processTableRow_MLTV(row);
                }
              }
            }
            // Row invalidation can be coalesced while Thunderbird inserts/recycles
            // rows. Re-read the bounded rendered pool on the next frame, after
            // the DOM/view indices settle, without relying on tagSort.
            scheduleRenderedTableRepaint_MLTV(doc);
          } catch (_) {}
        });
        
        mo.observe(tree, { childList: true, subtree: true, characterData: true });
        mo.__tmTableOwner = processTableRow_MLTV;
        doc.__tmTableSenderMO_MLTV = mo;
        tmMessageListTableViewDebugLog(`${LOG_PREFIX_MLTV} ✓ MutationObserver attached`);
      } catch (e) {
        console.error(`${LOG_PREFIX_MLTV} attachTableObserver failed:`, e);
      }
    }

    function detachTableObserver_MLTV(doc) {
      try {
        if (!doc) return;
        const observer = doc.__tmTableSenderMO_MLTV;
        if (observer?.__tmTableOwner === processTableRow_MLTV) {
          observer.disconnect();
          delete doc.__tmTableSenderMO_MLTV;
        }
        cancelScheduledTableRepaint_MLTV(doc);
      } catch (_) {}
    }

    // ═══════════════════════════════════════════════════════════════════════
    // ACTION LOOKUP — reads the `tm-action` string property stored on the
    // native msg hdr (written by MV3's actionCache → tmHdr.setAction path).
    // Local mork property, not touched by IMAP sync, synchronously readable.
    // Legacy `tm_*` keyword lookup is kept as a fallback for pre-backfill
    // rows and gets removed with the rest of the legacy machinery in Phase 4.
    // ═══════════════════════════════════════════════════════════════════════

    const TM_ACTION_PROP_NAME_MLTV = "tm-action";

    const _KEYWORD_TO_ACTION_MLTV = {
      tm_reply: "reply",
      tm_none: "none",
      tm_archive: "archive",
      tm_delete: "delete",
    };

    // Read only the native projection of canonical action state.
    function _lookupActionForRow_MLTV(hdr) {
      if (!_isInboxOrUnifiedInboxFolder_MLTV(hdr?.folder)) return null;
      try {
        const prop = hdr?.getStringProperty?.(TM_ACTION_PROP_NAME_MLTV) || "";
        if (prop) return String(prop);
      } catch (_) {}
      return null;
    }

    /**
     * Closed thread roots represent every hidden child in one visible row.
     * Aggregate their actions using the same priority order as card view;
     * expanded containers and ordinary rows continue to paint their own hdr.
     */
    function _aggregateActionForThread_MLTV(view, rowIndex, rootHdr) {
      if (!_isInboxOrUnifiedInboxFolder_MLTV(rootHdr?.folder)) return null;
      const fallback = _lookupActionForRow_MLTV(rootHdr);
      try {
        const isContainer = typeof view.isContainer === "function"
          ? view.isContainer(rowIndex)
          : false;
        if (!isContainer) return fallback;
        const isOpen = typeof view.isContainerOpen === "function"
          ? view.isContainerOpen(rowIndex)
          : false;
        if (isOpen) return fallback;
        if (typeof view.getThreadContainingIndex !== "function") return fallback;

        const thread = view.getThreadContainingIndex(rowIndex);
        const numChildren = thread?.numChildren | 0;
        if (numChildren <= 1) return fallback;

        let best = null;
        let bestRank = TM_ACTION_PRIORITY_MLTV.length;
        for (let i = 0; i < numChildren; i++) {
          let childHdr = null;
          try { childHdr = thread.getChildHdrAt(i); } catch (_) {}
          if (!childHdr) continue;
          const action = _lookupActionForRow_MLTV(childHdr);
          if (!action) continue;
          const rank = TM_ACTION_PRIORITY_MLTV.indexOf(action);
          if (rank < 0) continue;
          if (rank <= bestRank) {
            best = action;
            bestRank = rank;
          }
        }
        return best || fallback;
      } catch (_) {
        return fallback;
      }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // ROW PAINTING
    // ═══════════════════════════════════════════════════════════════════════

    function _isInboxOrUnifiedInboxFolder_MLTV(folder) {
      try {
        const Ci = globalThis.Ci;
        if (!Ci?.nsMsgFolderFlags) return false;
        const flags = folder?.flags ?? 0;
        const isInbox = folder?.isSpecialFolder
          ? folder.isSpecialFolder(Ci.nsMsgFolderFlags.Inbox, true)
          : (flags & Ci.nsMsgFolderFlags.Inbox);
        const isVirtual = !!(flags & Ci.nsMsgFolderFlags.Virtual);
        const isUnifiedInbox = isVirtual && /inbox/i.test(folder?.prettyName || folder?.name || "");
        return !!(isInbox || isUnifiedInbox);
      } catch (_) { return false; }
    }

    function _findDBView_MLTV(win) {
      if (win.gDBView) return win.gDBView;
      if (win.gFolderDisplay?.view?.dbView) return win.gFolderDisplay.view.dbView;

      let contentWin = null;
      try {
        const tabmail = win.document.getElementById("tabmail");
        contentWin = tabmail?.currentAbout3Pane
          || tabmail?.currentTabInfo?.chromeBrowser?.contentWindow
          || tabmail?.currentTabInfo?.browser?.contentWindow;
      } catch (_) {}

      if (contentWin) {
        if (contentWin.gDBView) return contentWin.gDBView;
        if (contentWin.gFolderDisplay?.view?.dbView) return contentWin.gFolderDisplay.view.dbView;
      }

      const tree = win.document.getElementById("threadTree")
        || contentWin?.document?.getElementById("threadTree")
        || win.document.querySelector("mail-message-list")?.shadowRoot?.getElementById("threadTree")
        || contentWin?.document?.querySelector("mail-message-list")?.shadowRoot?.getElementById("threadTree");
      return tree?.view?.dbView || null;
    }

    function _fireUntaggedMessage_MLTV(hdr, rowIndex, folderUri) {
      try {
        if (!UNTAGGED_COVERAGE_CONFIG_MLTV.enabled) return;
        if (!self._untaggedSubscriptions_MLTV.size) return;

        const messageId = hdr?.messageId || "";
        if (!messageId) return;

        // Try to get WebExtension message ID using messageManager.convert()
        let weMsgId = null;
        try {
          if (self._messageManager_MLTV) {
            const weMsg = self._messageManager_MLTV.convert(hdr);
            weMsgId = weMsg?.id || null;
          }
        } catch (_) {}

        const info = {
          messageKey: hdr?.messageKey ?? -1,
          messageId,
          weMsgId,
          folderUri: folderUri || "",
          rowIndex,
        };

        if (_untaggedCoverageLogCount_MLTV < UNTAGGED_COVERAGE_CONFIG_MLTV.logMax) {
          _untaggedCoverageLogCount_MLTV++;
          tmMessageListTableViewDebugLog(`${LOG_PREFIX_MLTV} Firing onUntaggedInboxMessages for:`, messageId.substring(0, 50), "weMsgId:", weMsgId);
        }

        try {
          self.extension.emit("onUntaggedInboxMessages", [info]);
        } catch (eFire) {
          console.warn(`${LOG_PREFIX_MLTV} Failed to fire onUntaggedInboxMessages event:`, eFire);
        }
      } catch (e) {
        console.warn(`${LOG_PREFIX_MLTV} _fireUntaggedMessage error:`, e);
      }
    }

    // Reverse of _KEYWORD_TO_ACTION_MLTV. Used to ask MailServices for the
    // color registered on the native `tm_*` tag def — still used for the
    // `--tag-color` inline var (card view's selected-state CSS reads it).
    const _ACTION_TO_KEYWORD_MLTV = {
      reply: "tm_reply",
      none: "tm_none",
      archive: "tm_archive",
      delete: "tm_delete",
    };

    function _colorForAction_MLTV(action) {
      const key = _ACTION_TO_KEYWORD_MLTV[action];
      if (!key) return null;
      return MailServices_MLTV?.tags?.getColorForKey?.(key) || null;
    }

    const _ACTION_CLASSES_MLTV = [
      "tm-action-reply",
      "tm-action-archive",
      "tm-action-delete",
      "tm-action-none",
    ];

    /**
     * Apply the paint signals to a row element:
     *   (1) Authoritative: inline `background-color` set to a tinted color-mix
     *       of the action's palette color — inline style beats any stylesheet.
     *   (2) Add `tm-action-<name>` class so the accent-stripe CSS rule (left
     *       border on first `<td>`) picks it up, and so card-view CSS can
     *       pattern-match in Phase 3.
     *   (3) Set `--tag-color` inline var — kept for card-view selected-state
     *       CSS that already reads it.
     */
    function _paintRowForAction_MLTV(row, action) {
      if (!row) return;
      try {
        for (const cls of _ACTION_CLASSES_MLTV) {
          if (row.classList?.contains(cls)) row.classList.remove(cls);
        }
        const color = action ? _colorForAction_MLTV(action) : null;
        if (action) {
          const cls = `tm-action-${action}`;
          if (_ACTION_CLASSES_MLTV.includes(cls)) row.classList.add(cls);
        }
        if (color) {
          row.style.setProperty("background-color", `color-mix(in srgb, ${color} 30%, transparent)`, "important");
          row.style.setProperty("--tag-color", color);
        } else {
          row.style.removeProperty("background-color");
          row.style.removeProperty("--tag-color");
        }
      } catch (_) {}
    }

    // The primary path remains threadTree.invalidateRow → fillRow. The observer schedules a
    // bounded rendered-row pass only when Thunderbird mutates the virtualized
    // table, covering a direct invalidation coalesced during insertion.

    function ensureTableEnhancements_MLTV(win) {
      try {
        const contentDocs = enumerateContentDocs_MLTV(win);
        for (const cdoc of contentDocs) {
          patchThreadRowPrototype_MLTV(cdoc);
          processAllTableRows_MLTV(cdoc);
          attachTableObserver_MLTV(cdoc);
        }
      } catch (e) {
        console.error(`${LOG_PREFIX_MLTV} ensureTableEnhancements error:`, e);
      }
    }

    function removeTableEnhancements_MLTV(win) {
      try {
        const contentDocs = enumerateContentDocs_MLTV(win);
        for (const cdoc of contentDocs) {
          unpatchThreadRowPrototype_MLTV(cdoc);
          detachTableObserver_MLTV(cdoc);
        }
      } catch (e) {
        console.error(`${LOG_PREFIX_MLTV} removeTableEnhancements error:`, e);
      }
    }

    function attachEventHooks_MLTV(win) {
      try {
        if (!win) return;
        const tabmail = win.document.getElementById("tabmail");
        const contentWin = getCurrentContentWin_MLTV(win);
        
        if (contentWin && !contentWin.__tmTableSenderFolderHandler_MLTV) {
          contentWin.__tmTableSenderFolderHandler_MLTV = () => {
            ensureTableEnhancements_MLTV(win);
          };
          contentWin.addEventListener("folderURIChanged", contentWin.__tmTableSenderFolderHandler_MLTV);
        }
        
        if (tabmail?.tabContainer && !win.__tmTableSenderTabHandler_MLTV) {
          win.__tmTableSenderTabHandler_MLTV = () => {
            ensureTableEnhancements_MLTV(win);
          };
          tabmail.tabContainer.addEventListener("TabSelect", win.__tmTableSenderTabHandler_MLTV);
        }
      } catch (e) {
        console.error(`${LOG_PREFIX_MLTV} attachEventHooks failed:`, e);
      }
    }

    function detachEventHooks_MLTV(win) {
      try {
        if (!win) return;
        const tabmail = win.document.getElementById("tabmail");
        
        if (tabmail?.tabContainer && win.__tmTableSenderTabHandler_MLTV) {
          tabmail.tabContainer.removeEventListener("TabSelect", win.__tmTableSenderTabHandler_MLTV);
          delete win.__tmTableSenderTabHandler_MLTV;
        }
        
        const contentDocs = enumerateContentDocs_MLTV(win);
        for (const cdoc of contentDocs) {
          const cw = cdoc?.defaultView;
          if (cw?.__tmTableSenderFolderHandler_MLTV) {
            cw.removeEventListener("folderURIChanged", cw.__tmTableSenderFolderHandler_MLTV);
            delete cw.__tmTableSenderFolderHandler_MLTV;
          }
        }
      } catch (_) {}
    }

    // ═══════════════════════════════════════════════════════════════════════
    // API FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════

    async function init_MLTV() {
      tmMessageListTableViewDebugLog(`${LOG_PREFIX_MLTV} ═══ init() called ═══`);
      if (!Services_MLTV?.wm) {
        console.error(`${LOG_PREFIX_MLTV} Services.wm not available!`);
        return;
      }
      if (isInitialized_MLTV) {
        tmMessageListTableViewDebugLog(`${LOG_PREFIX_MLTV} Already initialized, skipping`);
        return;
      }
      if (self._activeCleanup_MLTV && self._activeCleanup_MLTV !== cleanup_MLTV) {
        self._activeCleanup_MLTV();
      }
      self._activeCleanup_MLTV = cleanup_MLTV;
      isInitialized_MLTV = true;
      self._tmCleanups_MLTV.add(cleanup_MLTV);

      const setupWindow = (win) => {
        ensureTableEnhancements_MLTV(win);
        attachEventHooks_MLTV(win);
        whenThreadPaneLoaded(win, setupWindow);
      };
      const enumWin = Services_MLTV.wm.getEnumerator("mail:3pane");
      while (enumWin.hasMoreElements()) {
        const win = enumWin.getNext();
        if (win.document.readyState === "complete") {
          setupWindow(win);
        } else {
          setupWhenWindowLoads(win, setupWindow);
        }
      }

      windowListenerId_MLTV = context.extension.id + "-tmMessageListTableView";
      ExtensionSupport_MLTV.registerWindowListener(windowListenerId_MLTV, {
        chromeURLs: ["chrome://messenger/content/messenger.xhtml"],
        onLoadWindow: setupWindow,
      });

      tmMessageListTableViewDebugLog(`${LOG_PREFIX_MLTV} ✓ Initialization complete`);
    }

    function cleanup_MLTV() {
      cancelWindowLoads();
      self._tmCleanups_MLTV.delete(cleanup_MLTV);
      if (self._activeCleanup_MLTV !== cleanup_MLTV) return;
      self._activeCleanup_MLTV = null;
      tmMessageListTableViewDebugLog(`${LOG_PREFIX_MLTV} cleanup() called`);
      try {
        if (windowListenerId_MLTV) {
          ExtensionSupport_MLTV.unregisterWindowListener(windowListenerId_MLTV);
          windowListenerId_MLTV = null;
        }
      } catch (_) {}
      try {
        if (Services_MLTV?.wm) {
          const enumWin = Services_MLTV.wm.getEnumerator("mail:3pane");
          while (enumWin.hasMoreElements()) {
            const win = enumWin.getNext();
            detachEventHooks_MLTV(win);
            removeTableEnhancements_MLTV(win);
          }
        }
      } catch (e) {
        console.error(`${LOG_PREFIX_MLTV} cleanup error:`, e);
      }
      isInitialized_MLTV = false;
      tmMessageListTableViewDebugLog(`${LOG_PREFIX_MLTV} cleanup() complete`);
    }

    async function shutdown_MLTV() {
      tmMessageListTableViewDebugLog(`${LOG_PREFIX_MLTV} shutdown() called from WebExtension API`);
      cleanup_MLTV();
    }

    return {
      tmMessageListTableView: {
        init: init_MLTV,
        shutdown: shutdown_MLTV,

        // Fires when the recolor pass detects inbox rows with no cached
        // action — signals MV3 to enqueue for classification.
        onUntaggedInboxMessages: new ExtensionCommon_MLTV.EventManager({
          context,
          module: "tmMessageListTableView",
          event: "onUntaggedInboxMessages",
          name: "tmMessageListTableView.onUntaggedInboxMessages",
          extensionApi: self,
        }).api(),
      },
    };
  }
};
