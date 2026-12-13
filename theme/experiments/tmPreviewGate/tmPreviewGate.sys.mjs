/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/*
 * TabMail Preview Gate Experiment
 *
 * Purpose: prevent message preview content flash by gating the preview browser
 * element during navigation / before WebExtension scripts reveal content.
 *
 * IMPORTANT: experiment parent scripts share a global. All top-level bindings
 * here must be unique (do not reuse names from tmTheme.sys.mjs).
 */

const { ExtensionSupport: ExtensionSupportTMPreviewGate } = ChromeUtils.importESModule(
  "resource:///modules/ExtensionSupport.sys.mjs"
);
const { ExtensionCommon: ExtensionCommonTMPreviewGate } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionCommon.sys.mjs"
);
const { NetUtil: NetUtilTMPreviewGate } = ChromeUtils.importESModule(
  "resource://gre/modules/NetUtil.sys.mjs"
);

var ServicesTMPreviewGate = globalThis.Services;

// Gate all diagnostic logging behind a single flag to avoid synchronous console
// writes in the chrome process on every message selection / attribute mutation.
const PREVIEW_GATE_DEBUG = false;
function pgLog(...args) { if (PREVIEW_GATE_DEBUG) console.log(...args); }
function pgErr(...args) { console.error(...args); } // errors always log

pgLog(
  "[TabMail PreviewGate] experiment parent script loaded. Services present?",
  typeof ServicesTMPreviewGate !== "undefined"
);

var tmPreviewGate = class extends ExtensionCommonTMPreviewGate.ExtensionAPI {
  onShutdown(isAppShutdown) {
    pgLog(
      "[TabMail PreviewGate] onShutdown() called by Thunderbird, isAppShutdown:",
      isAppShutdown
    );
    this._tmShutdown = true;
    if (this._tmPreviewGateState) this._tmPreviewGateState.activeContext = null;
    try {
      for (const cleanup of this._tmCleanups || []) {
        cleanup();
        pgLog("[TabMail PreviewGate] ✓ Cleanup completed via onShutdown");
      }
    } catch (e) {
      pgErr("[TabMail PreviewGate] onShutdown cleanup failed:", e);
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

    const owner = this;
    owner._tmCleanups ??= new Set();
    // Keep global sheet and gate state across background context restarts.
    const previewState = owner._tmPreviewGateState ??= {};
    const listenerId = context.extension.id + "-tmPreviewGate";
    let windowListenerId = null;
    let isInitialized = false;
    let generation = 0;
    function retireContext() {
      cancelWindowLoads();
      generation++;
      if (previewState.activeContext === context) previewState.activeContext = null;
      owner._tmCleanups.delete(cleanup);
    }

    // Experiment-side toggle: preemptively gate the message preview on navigation.
    previewState.autoGateEnabled ??= false;

    // Module config (avoid scattering magic values)
    const PREVIEW_GATE_CONFIG = {
      mouseButtons: {
        primary: 0,
        auxiliary: 1,
        secondary: 2,
      },
    };
    
    // Serialize AGENT_SHEET operations so multiple init() calls from hot reload
    // don't interleave and leave us in a confused state.
    function withAgentSheetLock(ctx, fn, label) {
      try {
        const scheduledGeneration = generation;
        const prev = previewState.agentSheetLock || Promise.resolve();
        const next = prev
          .catch(() => {})
          .then(() => {
            if (!owner._tmShutdown && previewState.activeContext === ctx && scheduledGeneration === generation) return fn();
          })
          .catch((e) => {
            pgErr(`[TabMail PreviewGate] AGENT_SHEET op failed (${label || "unknown"}):`, e);
          });
        previewState.agentSheetLock = next;
        return next;
      } catch (e) {
        pgErr("[TabMail PreviewGate] withAgentSheetLock failed:", e);
        return Promise.resolve();
      }
    }

    // Read text from URL using privileged NetUtil.asyncFetch
    async function readTextPrivileged(url) {
      const uri = ServicesTMPreviewGate.io.newURI(url);
      return await new Promise((resolve, reject) => {
        NetUtilTMPreviewGate.asyncFetch(
          {
            uri,
            loadUsingSystemPrincipal: true,
            contentPolicyType: Ci.nsIContentPolicy.TYPE_OTHER,
          },
          (inputStream, status) => {
            try {
              if (!Components.isSuccessCode(status)) {
                reject(new Error("asyncFetch failed: " + status));
                return;
              }
              const data = NetUtilTMPreviewGate.readInputStreamToString(
                inputStream,
                inputStream.available()
              );
              inputStream.close();
              resolve(data);
            } catch (e) {
              reject(e);
            }
          }
        );
      });
    }

    async function loadPreviewGateCSS(context) {
      const url = context.extension.getURL(
        "theme/experiments/tmPreviewGate/previewGate.css"
      );
      return await readTextPrivileged(url);
    }

    async function registerAgentSheet(context) {
      const startedGeneration = generation;
      const sss = Cc["@mozilla.org/content/style-sheet-service;1"].getService(
        Ci.nsIStyleSheetService
      );
      const io = ServicesTMPreviewGate.io;

      // IMPORTANT: don't unregister-first. Keep current working gate sheet until the
      // replacement is registered successfully (atomic swap).
      const oldUri = previewState.agentSheetURI || null;

      const css = await loadPreviewGateCSS(context);
      if (owner._tmShutdown || previewState.activeContext !== context || startedGeneration !== generation) return;
      const cacheBuster = `${Date.now()}-${previewState.sheetVersion = (previewState.sheetVersion || 0) + 1}`;
      const completeCSS = `/* TabMail PreviewGate - Generated: ${cacheBuster} */\n${css}`;
      const dataURL =
        "data:text/css;charset=utf-8," + encodeURIComponent(completeCSS);
      const uri = io.newURI(dataURL);

      try {
        sss.loadAndRegisterSheet(uri, sss.AGENT_SHEET);
      } catch (e) {
        pgErr("[TabMail PreviewGate] loadAndRegisterSheet failed:", e);
        throw e;
      }
      pgLog(
        `[TabMail PreviewGate] ✓ Registered AGENT_SHEET (cache-buster: ${cacheBuster})`
      );
      try {
        const ok = sss.sheetRegistered(uri, sss.AGENT_SHEET);
        pgLog(
          `[TabMail PreviewGate] AGENT_SHEET post-check registeredNow=${ok} (cache-buster: ${cacheBuster})`
        );
      } catch (_) {}

      // Swap stored URI only after successful registration, then unregister old.
      previewState.agentSheetURI = uri;
      if (oldUri && oldUri !== uri) {
        try {
          if (sss.sheetRegistered(oldUri, sss.AGENT_SHEET)) {
            sss.unregisterSheet(oldUri, sss.AGENT_SHEET);
            pgLog("[TabMail PreviewGate] ✓ Unregistered old AGENT_SHEET after successful swap");
          }
        } catch (e) {
          pgErr("[TabMail PreviewGate] Could not unregister old AGENT_SHEET after swap:", e);
        }
      }
    }

    async function ensureAgentSheetRegistered(ctx, why) {
      const sss = Cc["@mozilla.org/content/style-sheet-service;1"].getService(
        Ci.nsIStyleSheetService
      );
      const uri = previewState.agentSheetURI || null;
      let stillRegistered = false;
      try {
        if (uri) stillRegistered = sss.sheetRegistered(uri, sss.AGENT_SHEET);
      } catch (_) {}

      pgLog(
        `[TabMail PreviewGate] AGENT_SHEET ensure (why=${String(why || "")}) storedURI=${!!uri} stillRegistered=${stillRegistered}`
      );
      if (uri && stillRegistered) return;
      await registerAgentSheet(ctx);
    }

    function unregisterAgentSheet(context) {
      const sss = Cc["@mozilla.org/content/style-sheet-service;1"].getService(
        Ci.nsIStyleSheetService
      );
      const uri = previewState.agentSheetURI;
      if (uri && sss.sheetRegistered(uri, sss.AGENT_SHEET)) {
        sss.unregisterSheet(uri, sss.AGENT_SHEET);
        pgLog("[TabMail PreviewGate] ✓ Unregistered AGENT_SHEET");
        delete previewState.agentSheetURI;
      }
    }

    // Cache enumerated docs per window to avoid repeated DOM traversal on every
    // select / gate cycle.  WeakMap keyed by window; auto-collected when window closes.
    const _docCacheByWin = new WeakMap();
    const DOC_CACHE_TTL_MS = 2000;

    function enumerateContentDocsCached(win) {
      const cached = _docCacheByWin.get(win);
      const now = Date.now();
      if (cached && (now - cached.ts) < DOC_CACHE_TTL_MS) return cached.docs;
      const docs = enumerateContentDocs(win);
      _docCacheByWin.set(win, { docs, ts: now });
      return docs;
    }

    function enumerateContentDocs(win) {
      const docs = [];
      try {
        const tabmail = win.document.getElementById("tabmail");
        if (!tabmail) return docs;

        const pushIf = (d) => {
          if (d && d.documentElement && !docs.includes(d)) docs.push(d);
        };

        try {
          const doc = tabmail.currentAbout3Pane?.document;
          if (doc) pushIf(doc);
        } catch (_) {}

        try {
          const infos = Array.isArray(tabmail.tabInfo) ? tabmail.tabInfo : [];
          for (const info of infos) {
            pushIf(info?.chromeBrowser?.contentDocument);
            pushIf(info?.browser?.contentDocument);
            try {
              const messageBrowser =
                info?.chromeBrowser?.contentDocument?.getElementById(
                  "messageBrowser"
                );
              if (messageBrowser?.contentDocument)
                pushIf(messageBrowser.contentDocument);
            } catch (_) {}
          }
        } catch (_) {}

        try {
          const about3paneDoc = tabmail.currentAbout3Pane?.document;
          if (about3paneDoc) {
            const messageBrowser =
              about3paneDoc.getElementById("messageBrowser") ||
              about3paneDoc.getElementById("multiMessageBrowser");
            if (messageBrowser?.contentDocument) pushIf(messageBrowser.contentDocument);
          }
        } catch (_) {}
      } catch (e) {
        pgErr("[TabMail PreviewGate] enumerateContentDocs failed:", e);
      }
      return docs;
    }

    function _setDocPreviewGated(doc, gated, why) {
      try {
        const el = doc?.documentElement;
        if (!el || !el.classList) return;
        if (gated) el.classList.add("tm-message-preview-gated");
        else el.classList.remove("tm-message-preview-gated");
        try {
          const href = String(doc.location?.href || "");
          if (href.includes("about:3pane") && gated) {
            pgLog(
              `[TabMail PreviewGate] AutoGate applied gated=${gated} why=${why || ""} href="${href}"`
            );
          }
        } catch (_) {}
      } catch (_) {}
    }

    function installPreviewAutoGateWatcherOnDoc(doc) {
      try {
        if (!doc || !doc.defaultView) return;
        const shared =
          doc.__tmPreviewGateAuto || (doc.__tmPreviewGateAuto = {});
        if (shared.installed) return;
        shared.installed = true;

        let docHref = "";
        try {
          docHref = String(doc.location?.href || "");
        } catch (_) {}

        const findPane = () => {
          try {
            // TB 145: message browser element appears as <browser id="messagepane" ...>
            return (
              doc.getElementById("messagepane") ||
              doc.querySelector("browser#messagepane")
            );
          } catch (_) {
            return null;
          }
        };

        const maybeGateNow = (why) => {
          if (!previewState.autoGateEnabled) return;
          try {
            _setDocPreviewGated(doc, true, `auto:${why}`);
          } catch (_) {}
        };

        const pane = findPane();
        if (pane) {
          try {
            const mo = new doc.defaultView.MutationObserver((muts) => {
              try {
                if (!previewState.autoGateEnabled) return;
                for (const m of muts || []) {
                  if (m.type === "attributes") {
                    try {
                      const an = String(m.attributeName || "");
                      pgLog(
                        `[TabMail PreviewGate] AutoGate: messagepane attr changed "${an}"`
                      );
                    } catch (_) {}
                    maybeGateNow(`attr:${m.attributeName || "?"}`);
                    break;
                  }
                }
              } catch (_) {}
            });
            mo.observe(pane, {
              attributes: true,
              attributeFilter: [
                "src",
                "currenturi",
                "currentURI",
                "uri",
                "remote",
                "disablehistory",
              ],
            });
            shared.paneMO = mo;
          } catch (e) {
            pgErr(
              `[TabMail PreviewGate] AutoGate: Failed to observe messagepane attributes: ${e}`
            );
          }

          try {
            shared.onLoadStart = () => maybeGateNow("loadstart");
            pane.addEventListener("loadstart", shared.onLoadStart, true);
          } catch (_) {}
          try {
            shared.onBeforeUnload = () => maybeGateNow("beforeunload");
            doc.defaultView.addEventListener(
              "beforeunload",
              shared.onBeforeUnload,
              true
            );
          } catch (_) {}

          pgLog(
            `[TabMail PreviewGate] AutoGate watcher installed (doc="${docHref || "?"}")`
          );
        } else {
          pgLog(
            `[TabMail PreviewGate] AutoGate: messagepane not found (doc="${docHref || "?"}") (will rely on later ensure pass)`
          );

          // TB 145: messagepane can be inserted lazily (often after the first selection).
          // Watch for it so the FIRST click is gated properly.
          try {
            const finderMO = new doc.defaultView.MutationObserver((muts) => {
              try {
                const p = findPane();
                if (!p) return;
                try {
                  finderMO.disconnect();
                } catch (_) {}
                try {
                  shared.paneFinderMO = null;
                  if (shared.paneFinderTimeout) {
                    doc.defaultView.clearTimeout(shared.paneFinderTimeout);
                    shared.paneFinderTimeout = null;
                  }
                } catch (_) {}
                pgLog(
                  `[TabMail PreviewGate] AutoGate: messagepane appeared; attaching watcher now (doc="${docHref || "?"}")`
                );
                // If auto-gate is enabled, gate immediately when the pane appears.
                try {
                  if (previewState.autoGateEnabled) {
                    _setDocPreviewGated(doc, true, "auto:messagepane-appeared");
                  }
                } catch (_) {}
                // Re-run installation (will attach attribute observer now that pane exists).
                try {
                  shared.installed = false;
                } catch (_) {}
                installPreviewAutoGateWatcherOnDoc(doc);
              } catch (_) {}
            });
            shared.paneFinderMO = finderMO;
            finderMO.observe(doc.documentElement || doc, { childList: true, subtree: true });
            // Auto-disconnect subtree observer after 10s to prevent indefinite DOM watching
            shared.paneFinderTimeout = doc.defaultView.setTimeout(() => {
              try {
                if (shared.paneFinderMO) {
                  shared.paneFinderMO.disconnect();
                  shared.paneFinderMO = null;
                  pgLog(`[TabMail PreviewGate] AutoGate: messagepane finder timed out (doc="${docHref || "?"}")`);
                }
              } catch (_) {}
            }, 10000);
            pgLog(
              `[TabMail PreviewGate] AutoGate: watching for messagepane insertion (doc="${docHref || "?"}")`
            );
          } catch (eMO) {
            pgErr(`[TabMail PreviewGate] AutoGate: failed to watch for messagepane insertion: ${eMO}`);
          }
        }
      } catch (e) {
        pgErr(`[TabMail PreviewGate] AutoGate install failed: ${e}`);
      }
    }

    function ensurePreviewGateWatchers(win) {
      try {
        // IMPORTANT: In TB 145, #messagepane may live either in the about:3pane content doc
        // or in the chrome://messenger document depending on layout/state.
        // Install the watcher on BOTH so the very first selection can be gated.
        try {
          installPreviewAutoGateWatcherOnDoc(win?.document);
        } catch (_) {}

        function setPreviewGatedForWindow(gated, why) {
          try {
            _setDocPreviewGated(win?.document, gated, why);
          } catch (_) {}
          try {
            const docs = enumerateContentDocsCached(win);
            for (const d of docs) {
              try {
                _setDocPreviewGated(d, gated, why);
              } catch (_) {}
            }
          } catch (_) {}
        }

        // Gate as early as possible: on user selection actions in the thread pane.
        // This prevents the "first click blink" where TB swaps content before our attribute observers run.
        function installPreGateOnDoc(doc) {
          try {
            if (!doc || !doc.defaultView) return;
            const shared = doc.__tmPreviewGateInteraction || (doc.__tmPreviewGateInteraction = {});
            if (shared.installed) return;

            const getDocHref = () => {
              try { return String(doc.location?.href || ""); } catch (_) { return ""; }
            };

                const tree = doc.getElementById && doc.getElementById("threadTree");
            if (!tree) {
              pgLog(
                `[TabMail PreviewGate] PreGate: threadTree not found; cannot attach selection listener (doc="${getDocHref() || "?"}")`
              );
                    return;
                  }
            shared.installed = true;

            // IMPORTANT:
            // Pre-gating on generic clicks (mousedown) can leave the preview masked indefinitely if the
            // click doesn't actually change selection / displayed message. Instead, gate on real selection
            // changes from the thread tree.
            shared.onSelect = (ev) => {
              try {
                if (!previewState.autoGateEnabled) return;
                setPreviewGatedForWindow(true, `user:threadTree-select doc="${getDocHref()}"`);
              } catch (_) {}
            };

            // Capture phase so we run before default handlers that trigger the message swap.
            tree.addEventListener("select", shared.onSelect, true);

            try {
              pgLog(
                `[TabMail PreviewGate] PreGate installed (doc="${getDocHref() || "?"}")`
              );
            } catch (_) {}
          } catch (_) {}
        }

        const contentDocs = enumerateContentDocsCached(win);
        for (const cdoc of contentDocs) {
          try {
            const href = String(cdoc.location?.href || "");
            if (href.startsWith("about:3pane")) {
              installPreviewAutoGateWatcherOnDoc(cdoc);
              installPreGateOnDoc(cdoc);
            }
          } catch (_) {}
        }
      } catch (e) {
        pgErr("[TabMail PreviewGate] ensurePreviewGateWatchers failed:", e);
      }
    }

    async function init(_opts = {}) {
      pgLog("[TabMail PreviewGate] ═══ init() called ═══");

      if (!ServicesTMPreviewGate || !ServicesTMPreviewGate.wm) {
        pgErr("[TabMail PreviewGate] Services.wm not available!");
        return;
      }
      if (owner._tmShutdown) return;
      if (previewState.retireContext && previewState.retireContext !== retireContext) {
        previewState.retireContext();
      }
      previewState.retireContext = retireContext;
      previewState.activeContext = context;
      owner._tmCleanups.add(cleanup);
      const startedGeneration = generation;

      if (isInitialized) {
        pgLog("[TabMail PreviewGate] Already initialized; ensuring AGENT_SHEET + watchers exist");
        try {
          await withAgentSheetLock(context, () => ensureAgentSheetRegistered(context, "init:alreadyInitialized"), "init:alreadyInitialized");
          if (startedGeneration !== generation) return;
        } catch (_) {}
        try {
          const enumWin = ServicesTMPreviewGate.wm.getEnumerator("mail:3pane");
          while (enumWin.hasMoreElements()) {
            const win = enumWin.getNext();
            ensurePreviewGateWatchers(win);
          }
        } catch (e) {
          pgErr("[TabMail PreviewGate] watcher ensure pass failed:", e);
        }
        return;
      }
      isInitialized = true;

      try {
        await withAgentSheetLock(context, () => ensureAgentSheetRegistered(context, "init:first"), "init:first");
        if (startedGeneration !== generation) return;
      } catch (e) {
        pgErr("[TabMail PreviewGate] Failed to register AGENT_SHEET:", e);
      }

      try {
        const enumWin = ServicesTMPreviewGate.wm.getEnumerator("mail:3pane");
        while (enumWin.hasMoreElements()) {
          const win = enumWin.getNext();
          if (win.document.readyState === "complete") {
            ensurePreviewGateWatchers(win);
          } else {
            setupWhenWindowLoads(win, loadedWin => {
              _docCacheByWin.delete(loadedWin);
              ensurePreviewGateWatchers(loadedWin);
            });
          }
        }
      } catch (e) {
        pgErr("[TabMail PreviewGate] init existing windows failed:", e);
      }

      try {
        windowListenerId = listenerId;
        // A new background context takes over the same extension's window id.
        ExtensionSupportTMPreviewGate.unregisterWindowListener(windowListenerId);
        ExtensionSupportTMPreviewGate.registerWindowListener(windowListenerId, {
          chromeURLs: ["chrome://messenger/content/messenger.xhtml"],
          onLoadWindow: function setupWindow(win) {
            ensurePreviewGateWatchers(win);
            whenThreadPaneLoaded(win, loadedWin => {
              _docCacheByWin.delete(loadedWin);
              setupWindow(loadedWin);
            });
          },
        });
      } catch (e) {
        pgErr("[TabMail PreviewGate] Failed to register window listener:", e);
      }
    }

    async function setMessagePreviewGated(opts = {}) {
      try {
        const gated = !!opts?.gated;
        const reason = String(opts?.reason || "");
        const cycleId = opts?.cycleId;

        if (!ServicesTMPreviewGate || !ServicesTMPreviewGate.wm) {
          pgLog(
            "[TabMail PreviewGate] setMessagePreviewGated: Services.wm not available"
          );
          return;
        }

        const enumWin = ServicesTMPreviewGate.wm.getEnumerator("mail:3pane");
        let winCount = 0;
        let docCount = 0;
        while (enumWin.hasMoreElements()) {
          const win = enumWin.getNext();
          try {
            const docEl = win?.document?.documentElement;
            if (!docEl || !docEl.classList) continue;
            if (gated) docEl.classList.add("tm-message-preview-gated");
            else docEl.classList.remove("tm-message-preview-gated");
            winCount++;
          } catch (_) {}

          try {
            const docs = enumerateContentDocsCached(win);
            for (const d of docs) {
              try {
                const dEl = d?.documentElement;
                if (!dEl || !dEl.classList) continue;
                if (gated) dEl.classList.add("tm-message-preview-gated");
                else dEl.classList.remove("tm-message-preview-gated");
                docCount++;

                try {
                  const href = String(d.location?.href || "");
                  const hasMsgBrowser =
                    !!d.getElementById("messageBrowser") ||
                    !!d.getElementById("multiMessageBrowser") ||
                    !!d.getElementById("messagepane");
                  if (hasMsgBrowser) {
                    pgLog(
                      `[TabMail PreviewGate] setMessagePreviewGated: targetDoc has message browser href="${href}" gated=${gated}`
                    );
                  }
                } catch (_) {}
              } catch (_) {}
            }
          } catch (_) {}
        }

        pgLog(
          `[TabMail PreviewGate] setMessagePreviewGated gated=${gated} reason="${reason}" cycle=${cycleId} windowsUpdated=${winCount} docsUpdated=${docCount}`
        );
      } catch (e) {
        pgErr("[TabMail PreviewGate] setMessagePreviewGated failed:", e);
      }
    }

    async function setPreviewAutoGateEnabled(opts = {}) {
      try {
        const enabled = !!opts?.enabled;
        const reason = String(opts?.reason || "");
        previewState.autoGateEnabled = enabled;
        pgLog(
          `[TabMail PreviewGate] setPreviewAutoGateEnabled enabled=${enabled} reason="${reason}"`
        );

        if (enabled && ServicesTMPreviewGate && ServicesTMPreviewGate.wm) {
          try {
            const enumWin = ServicesTMPreviewGate.wm.getEnumerator("mail:3pane");
            while (enumWin.hasMoreElements()) {
              const win = enumWin.getNext();
              ensurePreviewGateWatchers(win);
            }
          } catch (e2) {
            pgErr(
              `[TabMail PreviewGate] setPreviewAutoGateEnabled install pass failed: ${e2}`
            );
          }
        }
      } catch (e) {
        pgErr("[TabMail PreviewGate] setPreviewAutoGateEnabled failed:", e);
      }
    }

    function cleanup() {
      cancelWindowLoads();
      owner._tmCleanups.delete(cleanup);
      generation++;
      if (previewState.retireContext !== retireContext) return;
      delete previewState.retireContext;
      if (previewState.activeContext === context) previewState.activeContext = null;
      pgLog(
        "[TabMail PreviewGate] cleanup() called - cleaning up all resources."
      );

      try {
        unregisterAgentSheet(context);
      } catch (e) {
        pgErr("[TabMail PreviewGate] Failed to unregister AGENT_SHEET:", e);
      }

      try {
        // A replacement context may shut down before it assigns its local ID.
        try { ExtensionSupportTMPreviewGate.unregisterWindowListener(listenerId); } catch (_) {}
        windowListenerId = null;
      } catch (e) {
        pgErr("[TabMail PreviewGate] Error unregistering window listener:", e);
      }

      try {
        if (ServicesTMPreviewGate && ServicesTMPreviewGate.wm) {
          const enumWin = ServicesTMPreviewGate.wm.getEnumerator("mail:3pane");
          while (enumWin.hasMoreElements()) {
            const win = enumWin.getNext();
            // Also clean up watchers on the chrome document itself.
            try {
              const cdoc = win?.document;
              const pg = cdoc?.__tmPreviewGateAuto;
              if (pg?.paneMO) {
                try { pg.paneMO.disconnect(); } catch (_) {}
              }
              if (pg?.paneFinderMO) {
                try { pg.paneFinderMO.disconnect(); } catch (_) {}
              }
              if (pg?.onLoadStart) {
                try {
                  const pane =
                    cdoc.getElementById("messagepane") ||
                    cdoc.querySelector("browser#messagepane");
                  if (pane) pane.removeEventListener("loadstart", pg.onLoadStart, true);
                } catch (_) {}
              }
              if (pg?.onBeforeUnload) {
                try { cdoc.defaultView.removeEventListener("beforeunload", pg.onBeforeUnload, true); } catch (_) {}
              }
              try { delete cdoc.__tmPreviewGateAuto; } catch (_) {}
            } catch (_) {}

            // Cleanup early gating listeners on the chrome document as well.
            try {
              const cdoc = win?.document;
              const ig = cdoc?.__tmPreviewGateInteraction;
              if (ig?.onSelect) {
                try {
                  const tree = cdoc.getElementById && cdoc.getElementById("threadTree");
                  if (tree) tree.removeEventListener("select", ig.onSelect, true);
                } catch (_) {}
              }
              try { delete cdoc.__tmPreviewGateInteraction; } catch (_) {}
            } catch (_) {}

            try {
              win?.document?.documentElement?.classList?.remove(
                "tm-message-preview-gated"
              );
            } catch (_) {}

            try {
              const docs = enumerateContentDocs(win);
              for (const cdoc of docs) {
                try {
                  cdoc?.documentElement?.classList?.remove(
                    "tm-message-preview-gated"
                  );
                } catch (_) {}

                try {
                  const pg = cdoc.__tmPreviewGateAuto;
                  if (pg?.paneMO) {
                    try {
                      pg.paneMO.disconnect();
                    } catch (_) {}
                  }
                  if (pg?.paneFinderMO) {
                    try {
                      pg.paneFinderMO.disconnect();
                    } catch (_) {}
                  }
                  if (pg?.onLoadStart) {
                    try {
                      const pane =
                        cdoc.getElementById("messagepane") ||
                        cdoc.querySelector("browser#messagepane");
                      if (pane)
                        pane.removeEventListener("loadstart", pg.onLoadStart, true);
                    } catch (_) {}
                  }
                  if (pg?.onBeforeUnload) {
                    try {
                      cdoc.defaultView.removeEventListener(
                        "beforeunload",
                        pg.onBeforeUnload,
                        true
                      );
                    } catch (_) {}
                  }
                  try {
                    delete cdoc.__tmPreviewGateAuto;
                  } catch (_) {}
                } catch (_) {}

                // Cleanup early gating listeners (thread pane interaction pre-gate)
                try {
                  const ig = cdoc.__tmPreviewGateInteraction;
                  if (ig?.onSelect) {
                    try {
                      const tree = cdoc.getElementById && cdoc.getElementById("threadTree");
                      if (tree) tree.removeEventListener("select", ig.onSelect, true);
                    } catch (_) {}
                  }
                  try { delete cdoc.__tmPreviewGateInteraction; } catch (_) {}
                } catch (_) {}
              }
            } catch (_) {}
          }
        }
      } catch (e) {
        pgErr("[TabMail PreviewGate] Error during cleanup:", e);
      }

      isInitialized = false;
      pgLog("[TabMail PreviewGate] cleanup() complete");
    }



    async function shutdown() {
      pgLog("[TabMail PreviewGate] shutdown() called from WebExtension API");
      cleanup();
    }

    return {
      tmPreviewGate: {
        init,
        setMessagePreviewGated,
        setPreviewAutoGateEnabled,
        shutdown,
      },
    };
  }
};
