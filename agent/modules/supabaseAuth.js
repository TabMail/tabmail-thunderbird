/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// supabaseAuth.js – Supabase authentication helper for Thunderbird addon
import { getBackendUrl, SETTINGS } from "./config.js";
import { log } from "./utils.js";
import { ownServerFetch } from "./ownServerFetch.js";
import { newSigninKey, openSigninEnvelope } from "./signinEnvelope.js";

// Supabase client will be initialized via CDN script in the OAuth window
// For the addon itself, we manage tokens manually for better control

/**
 * Gets the stored Supabase session (access_token and refresh_token).
 * 
 * @returns {Promise<{access_token: string, refresh_token: string, expires_at: number}|null>}
 */
export async function getSession() {
  try {
    log("[SupabaseAuth] getSession() - fetching from storage...");
    const result = await browser.storage.local.get("supabaseSession");
    log(`[SupabaseAuth] getSession() - storage returned: ${result.supabaseSession ? "session found" : "no session"}`);
    return result.supabaseSession || null;
  } catch (e) {
    log(`[SupabaseAuth] Failed to get session: ${e}`, "error");
    return null;
  }
}

/**
 * Stores the Supabase session.
 *
 * @param {{access_token: string, refresh_token: string, expires_at: number}} session
 * @returns {Promise<boolean>} false when the write failed: the session stored before is still the one in use
 */
async function setSession(session) {
  try {
    await storeSession(session);
    log("[SupabaseAuth] Session stored successfully");
    return true;
  } catch (e) {
    log(`[SupabaseAuth] Failed to store session: ${e}`, "error");
    return false;
  }
}

/**
 * Clears the stored Supabase session.
 *
 * @param {string} [from] - a refused token refresh's clear: the refresh token it started from
 * @returns {Promise<boolean>} false when the write failed: the session is still stored
 */
async function clearSession(from) {
  try {
    await storeSession(null, from);
    log(from === undefined ? "[SupabaseAuth] Session cleared" : "[SupabaseAuth] Refused session cleared, unless a newer one replaced it");
    return true;
  } catch (e) {
    log(`[SupabaseAuth] Failed to clear session: ${e}`, "error");
    return false;
  }
}

// ─── The one session writer ─────────────────────────────────────────────

// The background page stores the session; a page (the popup, a settings page, a chat window) asks it to.
let _sessionHost = false;
// The background's session writes, one after another, so each compares against the one stored before it.
let _sessionWrites = Promise.resolve();

/** Makes this realm the one that stores the session: called by the background page at startup. */
export function initSessionHost() {
  _sessionHost = true;
}

const SESSION_RENEWAL_ALARM = "tabmail-session-renewal";

/**
 * Renews the stored session soon after Thunderbird starts and then once a day, so a session is never ended as
 * unused while the add-on runs with AI and Device Sync off. The background page calls it while it loads: the
 * alarm can be what woke it. Signed out, it does nothing.
 */
export async function initSessionRenewal() {
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm?.name === SESSION_RENEWAL_ALARM) return getAccessToken();
  });
  // Kept when it is there: this page loads again after every suspend, and a new alarm would start the wait over.
  if (await browser.alarms.get(SESSION_RENEWAL_ALARM)) return;
  await browser.alarms.create(SESSION_RENEWAL_ALARM, {
    delayInMinutes: SETTINGS.authSessionRenewalFirstMinutes,
    periodInMinutes: SETTINGS.authSessionRenewalMinutes,
  });
}

/** The background's "store-session" runtime message handler: returns the write's promise. */
export function handleStoreSessionMessage(message) {
  return storeSession(message?.session ?? null, message?.from).then(
    () => ({ ok: true }),
    (e) => ({ ok: false, error: String(e) }),
  );
}

/** The account a session's access token was issued to (its subject), or null when it cannot be read. */
export function accountOf(session) {
  try {
    const part = session.access_token.split(".")[1];
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - (part.length % 4)) % 4));
    const sub = JSON.parse(json).sub;
    return typeof sub === "string" && sub !== "" ? sub : null;
  } catch (_) {
    return null;
  }
}

/** Whether two sessions are the same account. Signed out (null, or a session that could not be read) is
 * never the same as anything, so a sign-out always closes Device Sync, and so does a session whose
 * account cannot be read. */
function sameAccount(a, b) {
  if (!a || !b) return false;
  const account = accountOf(a);
  return account !== null && account === accountOf(b);
}

/**
 * Every write of the session, from every sign-in, token refresh and sign-out, in every page: the sign-in
 * is which devices this one syncs with (DS-DEVICE). When the account changes, by any path, Device Sync
 * leaves the old account's devices before the new session is stored, so nothing is sent to them or taken
 * from them after it, then connects as the new account. Nothing on the device is removed.
 *
 * The stored session is the only truth. A token refresh's write (`from`) is a compare against it: it is
 * written only while the stored session is still the one the refresh started from, so a refresh that
 * finishes after a newer sign-in or a sign-out never replaces it (#201), and one whose stored session
 * cannot be read is not written.
 * @param {{access_token: string, refresh_token: string, expires_at: number}|null} session - null signs out
 * @param {string} [from] - a token refresh's write: the refresh token it started from
 */
function storeSession(session, from) {
  if (!_sessionHost) {
    return browser.runtime.sendMessage({ command: "store-session", session, from }).then((response) => {
      if (!response?.ok) throw new Error(response?.error || "the background did not store the session");
    });
  }
  const write = _sessionWrites.then(() => switchSession(session, from));
  _sessionWrites = write.catch(() => {});
  return write;
}

async function switchSession(session, from) {
  // A read that fails is no session: a sign-in or sign-out goes ahead (signed out is never the same
  // account, so Device Sync follows); a refresh's write is not stored.
  const stored = await getSession();
  if (from !== undefined && stored?.refresh_token !== from) {
    log("[SupabaseAuth] Refresh not stored: a newer sign-in or a sign-out replaced the session it refreshed");
    return;
  }
  const write = () => (session
    ? browser.storage.local.set({ supabaseSession: session })
    : browser.storage.local.remove("supabaseSession"));
  if (sameAccount(stored, session)) return write();
  // Leaving never waits: messages still waiting from the old devices are dropped, nothing more is sent.
  const { changeAccount } = await import("./deviceSync.js");
  return changeAccount(write, !!session);
}

// A token is refreshed when it expires within this many seconds.
const REFRESH_BEFORE_EXPIRY_S = 60;

/** Whether a session's access token is expired or expires soon, so it is refreshed before use. */
function needsRefresh(session) {
  const now = Math.floor(Date.now() / 1000);
  log(`[SupabaseAuth] Token expires_at: ${session.expires_at}, now: ${now}, diff: ${session.expires_at - now}s`);
  return !!session.expires_at && session.expires_at - now < REFRESH_BEFORE_EXPIRY_S;
}

/**
 * Gets a valid access token of the session stored now, refreshing it if necessary.
 *
 * The stored session is the only answer. A refresh stores its session through a compare against the one
 * it started from and answers nothing, so after it the stored session is read again: a caller never gets
 * a token that was not stored, or one of a session a newer sign-in or a sign-out replaced (#203). Callers
 * of the same session join one refresh; each runs at most one.
 *
 * @returns {Promise<string|null>} The access token, or null if signed out or no valid session is stored
 */
export async function getAccessToken() {
  log("[SupabaseAuth] getAccessToken() called");
  const session = await getSession();
  log(`[SupabaseAuth] getSession() returned: ${session ? "session found" : "null"}`);
  if (!session) {
    log("[SupabaseAuth] No session, returning null");
    return null;
  }
  if (!needsRefresh(session)) {
    log("[SupabaseAuth] Returning existing access token");
    return session.access_token;
  }

  log("[SupabaseAuth] Token expired or expiring soon, refreshing...");
  await refreshOnce(session.refresh_token);
  const stored = await getSession();
  if (!stored || needsRefresh(stored)) {
    log("[SupabaseAuth] No valid session stored after the refresh, returning null", "warn");
    return null;
  }
  log("[SupabaseAuth] Returning the stored access token after the refresh");
  return stored.access_token;
}

/** What a signed-in user is told when a token, or our server's answer, could not be had. */
export const SERVER_UNREACHABLE = "TabMail's server could not be reached. Please try again.";

/**
 * What to tell the user when `getAccessToken` answered none. With a session still stored they are signed in, and
 * its refresh could not be made (offline, or the sign-in service is down): only a user with none is asked to sign in.
 *
 * @param {string} signInText - the text for a user who is signed out
 * @returns {Promise<string>}
 */
export async function noTokenText(signInText) {
  return (await getSession()) ? SERVER_UNREACHABLE : signInText;
}

/** Joins the refresh of `refreshToken`'s session under way in this realm, or starts it. Settles when it
 * is done, with nothing: its outcome is the stored session. */
function refreshOnce(refreshToken) {
  const running = _refreshes.get(refreshToken);
  if (running) {
    log("[SupabaseAuth] Refresh of this session already in progress, waiting for it...");
    return running;
  }
  log("[SupabaseAuth] Starting new refresh (no other refresh of this session in progress)");
  const refresh = performTokenRefreshWithRetry(refreshToken).finally(() => {
    if (_refreshes.get(refreshToken) === refresh) _refreshes.delete(refreshToken);
    log("[SupabaseAuth] Refresh completed, cleared in-progress entry");
  });
  _refreshes.set(refreshToken, refresh);
  return refresh;
}

/**
 * Performs token refresh with retry logic and exponential backoff. Answers nothing: a refreshed session
 * is stored through the compare, and a refused one is cleared through it.
 *
 * @param {string} refreshToken - The refresh token to use
 */
async function performTokenRefreshWithRetry(refreshToken) {
  const maxRetries = SETTINGS.authTokenRefreshRetries;
  let refused = false; // whether the sign-in service refused the session on any attempt

  // The sign-in project, read once for every attempt: a debug mode switch during the retries never sends this
  // refresh token to the other project. A failed read sends nothing and keeps the session, like a network failure.
  let project;
  try {
    project = await authProject();
  } catch (e) {
    log(`[SupabaseAuth] Could not read the sign-in project, keeping session for later retry: ${e}`, "warn");
    return;
  }

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    log(`[SupabaseAuth] Refresh attempt ${attempt}/${maxRetries}`);
    // One request at a time in the whole add-on: the service takes a refresh token once, and the background and every
    // open page can need a new token at the same moment. Each attempt takes the lock anew, never while it backs off.
    const attemptOnce = async (send) => {
      // Renewed by another page, or replaced by a sign-in or a sign-out: that session is the answer.
      if ((await getSession())?.refresh_token !== refreshToken) return REFRESH_ANSWERED;
      return send ? refreshAccessToken(refreshToken, project) : REFRESH_NETWORK_ERROR;
    };
    let refreshed = await navigator.locks.request(SESSION_RENEWAL_LOCK, { ifAvailable: true }, (lock) => (lock ? attemptOnce(true) : REFRESH_ELSEWHERE));
    if (refreshed === REFRESH_ELSEWHERE) {
      // The page that holds the lock makes this attempt for both, so slow attempts never add up.
      refreshed = await navigator.locks.request(SESSION_RENEWAL_LOCK, () => attemptOnce(false));
    }

    if (refreshed === REFRESH_ANSWERED) return;

    if (refreshed !== REFRESH_NETWORK_ERROR) refused = true;

    // If this was the last attempt, give up
    if (attempt === maxRetries) {
      if (!refused) {
        // No attempt was refused by the sign-in service: the session is likely
        // still valid. Keep it so the next getAccessToken() call can retry later.
        log("[SupabaseAuth] All refresh attempts failed without a refusal of the session, keeping it for later retry", "warn");
      } else {
        // The sign-in service refused the session.
        // Through the compare: a newer sign-in or a sign-out that replaced it while it waited stays.
        log("[SupabaseAuth] Session refused by the sign-in service, clearing it", "error");
        await clearSession(refreshToken);
      }
      return;
    }

    // Wait before retrying (exponential backoff: 1s, 2s, 4s)
    const backoffMs = 1000 * Math.pow(2, attempt - 1);
    log(`[SupabaseAuth] Refresh failed, retrying in ${backoffMs}ms...`, "warn");
    await sleep(backoffMs);
  }
}

/**
 * The sign-in project and site debug mode names, read once at the start of an operation: production, or in
 * debug mode the dev project and the dev site serving the same sign-in pages against it. Switching debug mode
 * signs the account out first (the options page), so a session always refreshes at the project that issued it.
 * A failed storage read fails the operation; it never picks an environment.
 * @returns {Promise<{supabaseUrl: string, supabaseAnonKey: string, siteUrl: string}>}
 */
export async function authProject() {
  const debugMode = (await browser.storage.local.get({ debugModeDevProject: false })).debugModeDevProject === true;
  return debugMode
    ? { supabaseUrl: SETTINGS.devSupabaseUrl, supabaseAnonKey: SETTINGS.devSupabaseAnonKey, siteUrl: SETTINGS.devSiteUrl }
    : { supabaseUrl: SETTINGS.supabaseUrl, supabaseAnonKey: SETTINGS.supabaseAnonKey, siteUrl: SETTINGS.siteUrl };
}

/**
 * The consent page (age and Terms) on the sign-in project's site: it writes to that project, so in debug mode
 * it is the dev site's.
 * @returns {Promise<string>}
 */
export async function consentPageUrl() {
  return `${(await authProject()).siteUrl}${SETTINGS.consentPath}?client=thunderbird`;
}

// Sentinel returned by refreshAccessToken for every failure that is not the sign-in
// service refusing the session (network error, 5xx, rate limit, refused public key).
const REFRESH_NETWORK_ERROR = Symbol("REFRESH_NETWORK_ERROR");
// The browser lock every page and the background share, freed also when the page that holds it closes.
const SESSION_RENEWAL_LOCK = "tabmail-session-renewal";
// Sentinel returned by refreshAccessToken when the server answered with a new session: it was offered
// to the stored session through the compare, and is not sent again.
const REFRESH_ANSWERED = Symbol("REFRESH_ANSWERED");
// Another page is making a refresh attempt: it holds the lock.
const REFRESH_ELSEWHERE = Symbol("REFRESH_ELSEWHERE");

/**
 * Refreshes the access token using the refresh token, and stores the new session through the compare
 * against the one it started from.
 *
 * @param {string} refreshToken
 * @param {{supabaseUrl: string, supabaseAnonKey: string}} project - the sign-in project the refresh started at
 * @returns {Promise<null|Symbol>}
 *   - REFRESH_ANSWERED when the server answered with a new session (stored, or not: the stored session says)
 *   - null when the sign-in service refused the session (400 with an `error_code`)
 *   - REFRESH_NETWORK_ERROR on every other failure: it says nothing about the session
 */
async function refreshAccessToken(refreshToken, project) {
  // Deadline for the whole HTTP attempt — connect, headers AND body read. It is
  // deliberately NOT cleared at response headers: a body that never arrives is
  // the same wedge as a connection that never opens (issue #55). Expiry aborts
  // the fetch itself, which lands in the catch below as a transient failure.
  const abortController = new AbortController();
  const deadline = setTimeout(() => {
    log(`[SupabaseAuth] Token refresh timed out after ${SETTINGS.authTokenRefreshTimeoutMs}ms — aborting`, "warn");
    abortController.abort();
  }, SETTINGS.authTokenRefreshTimeoutMs);
  try {
    log("[SupabaseAuth] Refreshing access token...");
    const response = await ownServerFetch(`${project.supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": project.supabaseAnonKey,
      },
      body: JSON.stringify({
        refresh_token: refreshToken,
      }),
      signal: abortController.signal,
    });

    if (!response.ok) {
      // Log detailed error information
      let errorDetails = `status=${response.status}`;
      let errorCode = null;
      try {
        const errorData = await response.json();
        errorCode = errorData.error_code;
        errorDetails += `, error=${errorCode || errorData.error || "unknown"}`;
        if (errorData.error_description) {
          errorDetails += `, desc="${errorData.error_description}"`;
        }
        log(`[SupabaseAuth] Token refresh failed: ${errorDetails}`, "error");
      } catch (_) {
        log(`[SupabaseAuth] Token refresh failed: ${errorDetails}`, "error");
      }
      // The sign-in service refuses a session with 400 and an `error_code`. Any other answer is about
      // something else: 429 a rate limit, 409 simultaneous refreshes, 401 the gateway refusing our public
      // key, 403 a proxy or firewall. None of them may sign the user out.
      return response.status === 400 && typeof errorCode === "string" ? null : REFRESH_NETWORK_ERROR;
    }

    const data = await response.json();
    const newSession = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      // On this computer's clock, which `needsRefresh` compares it with. On a clock an hour ahead the service's own
      // `expires_at` has always passed, and every renewed session would be renewed again.
      expires_at: Math.floor(Date.now() / 1000) + data.expires_in,
    };

    try {
      await storeSession(newSession, refreshToken);
      log("[SupabaseAuth] Token refresh answered; stored unless a newer session replaced the refreshed one");
    } catch (e) {
      // Not sent again: the server has already rotated the refresh token it was sent.
      log(`[SupabaseAuth] Refreshed session not stored: ${e}`, "error");
    }
    return REFRESH_ANSWERED;
  } catch (e) {
    log(`[SupabaseAuth] Token refresh network error: ${e.message || e}`, "error");
    return REFRESH_NETWORK_ERROR;
  } finally {
    clearTimeout(deadline);
  }
}

/**
 * Checks if the user is currently logged in to Supabase.
 * 
 * @returns {Promise<boolean>} true if logged in, false otherwise
 */
export async function isLoggedIn() {
  try {
    const accessToken = await getAccessToken();
    if (!accessToken) {
      log("[SupabaseAuth] No valid access token, not logged in");
      return false;
    }

    // Verify token with the Unified Backend's /whoami endpoint
    const whoamiBase = await getBackendUrl("whoami");
    const whoamiUrl = `${whoamiBase}/whoami?t=${Date.now()}`;
    const resp = await ownServerFetch(whoamiUrl, {
      method: "GET",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Accept": "application/json",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache"
      },
    });

    log(`[SupabaseAuth] isLoggedIn check: status=${resp.status}, ok=${resp.ok}`);

    if (!resp.ok) {
      log("[SupabaseAuth] isLoggedIn: response not ok, not authenticated");
      return false;
    }

    const contentType = resp.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      const text = await resp.text();
      log(`[SupabaseAuth] isLoggedIn: Got non-JSON response (${contentType}, len=${text.length})`);
      return false;
    }

    const data = await resp.json();
    const loggedIn = data && data.logged_in === true;
    log(`[SupabaseAuth] isLoggedIn: logged_in=${data?.logged_in}, has_subscription=${data?.has_subscription}, consent_required=${data?.consent_required}`);
    if (data?.consent) {
      log(
        `[SupabaseAuth] Consent flags: confirmed_age_18=${data?.consent?.confirmed_age_18}, agreed_to_terms=${data?.consent?.agreed_to_terms}, agreed_to_privacy=${data?.consent?.agreed_to_privacy}`
      );
    }

    return loggedIn;
  } catch (e) {
    log(`[SupabaseAuth] isLoggedIn check failed: ${e}`);
    return false;
  }
}

// The consent check under way: a sign-in and a call refused for consent join one, so one window opens.
let _consentCheck = null;

/**
 * Ensure the user has completed the post-signin consent gate (18+ + Terms/Privacy).
 *
 * This is primarily used by Thunderbird: the website can redirect via header.js,
 * but the add-on needs to actively check and open the consent page if required.
 *
 * @returns {Promise<boolean>} true if consent is satisfied (or not required), false if user didn't complete it in time
 */
export function ensureConsentSatisfied() {
  _consentCheck ??= checkConsent().finally(() => { _consentCheck = null; });
  return _consentCheck;
}

async function checkConsent() {
  try {
    const accessToken = await getAccessToken();
    if (!accessToken) {
      log("[SupabaseAuth] ensureConsentSatisfied: No access token (not logged in)");
      return false;
    }

    const whoamiBase = await getBackendUrl("whoami");
    const whoamiUrl = `${whoamiBase}/whoami?t=${Date.now()}`;

    log(`[SupabaseAuth] ensureConsentSatisfied: Checking whoami at ${whoamiUrl}`);
    const resp = await ownServerFetch(whoamiUrl, {
      method: "GET",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Accept": "application/json",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache"
      }
    });

    if (!resp.ok) {
      log(`[SupabaseAuth] ensureConsentSatisfied: whoami not ok: status=${resp.status}`, "warn");
      return false;
    }

    const data = await resp.json();
    const consentRequired = data?.consent_required === true;
    log(`[SupabaseAuth] ensureConsentSatisfied: consent_required=${consentRequired}`);

    if (!consentRequired) {
      return true;
    }

    // Open consent page in a popup window. When opened with client=thunderbird,
    // the page will show a "you can close this window" message and attempt window.close().
    // We also close the popup ourselves once whoami reports consent is satisfied.
    const consentPath = data?.consent_path || "/consent.html";
    if (consentPath !== "/consent.html") {
      log(`[SupabaseAuth] Consent path differs from expected (/consent.html): ${consentPath}`, "warn");
    }
    const consentUrl = await consentPageUrl();
    log(`[SupabaseAuth] Opening consent popup: ${consentUrl}`);

    const consentWin = await browser.windows.create({
      url: consentUrl,
      type: "popup",
      width: SETTINGS.authWindow.defaultWidth,
      height: SETTINGS.authWindow.defaultHeight
    });
    const consentWinId = consentWin?.id;
    log(`[SupabaseAuth] Consent popup opened: windowId=${consentWinId}`);

    // Popup uses fixed dimensions now - no resize handling needed

    const timeoutMs = SETTINGS.authConsentTimeoutMs;
    const pollIntervalMs = SETTINGS.authConsentPollIntervalMs;
    const t0 = Date.now();
    let pollCount = 0;
    let result = false;

    while (Date.now() - t0 < timeoutMs) {
      await sleep(pollIntervalMs);
      pollCount++;

      // If user closed the consent window, stop waiting.
      if (consentWinId != null) {
        try {
          await browser.windows.get(consentWinId);
        } catch (e) {
          log(`[SupabaseAuth] Consent popup was closed by user (windowId=${consentWinId})`, "warn");
          result = false;
          break;
        }
      }

      const at = await getAccessToken();
      if (!at) {
        log("[SupabaseAuth] Consent poll: lost access token", "warn");
        result = false;
        break;
      }

      const checkResp = await ownServerFetch(`${whoamiBase}/whoami?t=${Date.now()}`, {
        method: "GET",
        headers: {
          "Authorization": `Bearer ${at}`,
          "Accept": "application/json",
          "Cache-Control": "no-cache, no-store, must-revalidate",
          "Pragma": "no-cache"
        }
      });

      if (!checkResp.ok) {
        log(`[SupabaseAuth] Consent poll: whoami not ok: status=${checkResp.status}`, "warn");
        continue;
      }

      const checkData = await checkResp.json();
      const stillRequired = checkData?.consent_required === true;
      if (pollCount % 3 === 0) {
        log(`[SupabaseAuth] Consent poll: consent_required=${stillRequired} (poll #${pollCount})`);
      }

      if (!stillRequired) {
        log("[SupabaseAuth] Consent completed!");
        // Close consent popup (best-effort)
        if (consentWinId != null) {
          try {
            await browser.windows.remove(consentWinId);
            log("[SupabaseAuth] Closed consent popup");
          } catch (e) {
            log(`[SupabaseAuth] Failed to close consent popup (non-fatal): ${e}`, "warn");
          }
        }
        result = true;
        break;
      }
    }

    if (!result) {
      log("[SupabaseAuth] Consent not completed (timeout or interrupted)", "warn");
    }


    return result;
  } catch (e) {
    log(`[SupabaseAuth] ensureConsentSatisfied failed: ${e}`, "error");
    return false;
  }
}

/**
 * Opens Supabase OAuth in a popup window. Uses content script (stay-in-window.js)
 * to prevent external browser opens.
 * 
 * Auth flow (no host permissions needed!):
 * 1. Open signin popup → User authenticates via OAuth
 * 2. Supabase redirects to /auth/tb-callback → Page extracts session, syncs Stripe
 * 3. Callback redirects to /auth/tb-done#c=<envelope>: the session sealed to this sign-in's one-time key
 *    (signinEnvelope.js), so the window's address never holds it in the clear
 * 4. Addon reads and opens the envelope from tab.url (no script injection!)
 * 5. Store session and close popup
 * 
 * After timeout, shows a "timeout" page instead of closing window (better UX).
 * Popup uses fixed dimensions (no dynamic resizing).
 * 
 * @returns {Promise<boolean>} true if signed in successfully, false if the user cancelled, it timed out or the
 *   session could not be stored
 */
export async function ensureSignedIn() {
  const timeoutMs = SETTINGS.authSignInTimeoutMs;
  const authWindowConfig = SETTINGS.authWindow;
  let navTargetListener = null;

  try {
    log("[SupabaseAuth] Starting OAuth sign-in flow");

    // Open the signin page which shows all available providers
    // The signin page will handle provider selection and redirect to OAuth
    const project = await authProject();
    // A one-time key for this sign-in: the website seals the session to it.
    const signinKey = await newSigninKey();
    const signinUrl = `${project.siteUrl}/signin.html?client=thunderbird&key=${signinKey.publicKey}`;
    // The session arrives only on this site's own done page, compared by exact origin and path, and only sealed.
    const donePrefix = `${project.siteUrl}/auth/tb-done#c=`;
    log(`[SupabaseAuth] Opening signin page: ${signinUrl}`);

    // 1) Open a popup window for the signin page with initial dimensions from config
    const win = await browser.windows.create({
      url: signinUrl,
      type: "popup",
      width: authWindowConfig.defaultWidth,
      height: authWindowConfig.defaultHeight,
    });

    log(`[SupabaseAuth] Created popup window with ID: ${win.id}`);

    // Store window ID for concurrent re-auth detection
    _reAuthWindowId = win.id;

    // Get the tab from the window
    const tabs = await browser.tabs.query({ windowId: win.id, active: true });
    if (!tabs || tabs.length === 0) {
      throw new Error("Failed to get tab from popup window");
    }
    const popupTab = tabs[0];

    log(`[SupabaseAuth] Popup tab ID: ${popupTab.id}`);

    // Set up navigation target interceptor
    navTargetListener = async (details) => {
      if (details.sourceTabId === popupTab.id) {
        log(`[SupabaseAuth] ⚠️ INTERCEPTING new navigation target from popup!`);
        try {
          await browser.tabs.update(popupTab.id, { url: details.url });
          await browser.tabs.remove(details.tabId);
          log("[SupabaseAuth] Folded navigation back into popup");
        } catch (e) {
          log(`[SupabaseAuth] Failed to fold navigation back: ${e}`, "warn");
        }
      }
    };
    browser.webNavigation.onCreatedNavigationTarget.addListener(navTargetListener);

    // 3) Monitor the tab URL and extract tokens when callback page is reached
    const t0 = Date.now();
    let pollCount = 0;

    log(`[SupabaseAuth] Starting OAuth polling loop (${Math.floor(timeoutMs/1000)}s timeout)...`);

    while (true) {
      await sleep(1000);
      pollCount++;

      // Check for timeout
      if (Date.now() - t0 >= timeoutMs) {
        log("[SupabaseAuth] Sign-in timed out, showing timeout page", "warn");
        if (navTargetListener) {
          browser.webNavigation.onCreatedNavigationTarget.removeListener(navTargetListener);
        }
        try {
          const timeoutPageUrl = browser.runtime.getURL(`agent/pages/auth-timeout.html?returnUrl=${encodeURIComponent(signinUrl)}`);
          await browser.tabs.update(popupTab.id, { url: timeoutPageUrl });
          log("[SupabaseAuth] Navigated to timeout page");
        } catch (e) {
          log(`[SupabaseAuth] Failed to navigate to timeout page: ${e}`, "warn");
          try { await browser.windows.remove(win.id); } catch(_) {}
        }
        return false;
      }

      // Check if window was closed by user
      try {
        await browser.windows.get(win.id);

        // Check if we're on the timeout page
        try {
          const tab = await browser.tabs.get(popupTab.id);
          if (tab.url && tab.url.includes('auth-timeout.html')) {
            log("[SupabaseAuth] User is on timeout page, treating as cancellation");
            if (navTargetListener) {
              browser.webNavigation.onCreatedNavigationTarget.removeListener(navTargetListener);
            }
            return false;
          }

          // Check if we've reached the TB done page (session in URL hash)
          // URL format: /auth/tb-done#c=<envelope>
          // This approach requires NO host permissions or script injection!
          if (tab.url && tab.url.startsWith(donePrefix)) {
            log(`[SupabaseAuth] Detected TB done page with session in URL`);
            
            try {
              // Open the sealed session from the URL hash
              const session = await openSigninEnvelope(tab.url.slice(donePrefix.length), signinKey);
              
              log(`[SupabaseAuth] ✓ Extracted session for user: ${session.user?.email}`);
              
              // Store the session
              const stored = await setSession({
                access_token: session.access_token,
                refresh_token: session.refresh_token,
                expires_at: session.expires_at
              });

              if (navTargetListener) {
                browser.webNavigation.onCreatedNavigationTarget.removeListener(navTargetListener);
              }

              await sleep(300);
              try { await browser.windows.remove(win.id); } catch(_) {}
              if (!stored) {
                log("[SupabaseAuth] Sign-in failed: its session could not be stored", "error");
                return false;
              }
              log("[SupabaseAuth] Sign-in complete, popup closed");

              // NOTE: The icon and a bubble without a summary follow the stored session by themselves.

              // Post-signin consent gating (opens consent page if required)
              try {
                const consentOk = await ensureConsentSatisfied();
                await browser.storage.local.set({ tabmailConsentRequired: !consentOk });
                log(`[SupabaseAuth] Consent gate result: consentOk=${consentOk}, stored tabmailConsentRequired=${!consentOk}`);
              } catch (e) {
                log(`[SupabaseAuth] Consent gating failed (non-fatal): ${e}`, "warn");
              }

              return true;
            } catch (parseError) {
              log(`[SupabaseAuth] Failed to open session from URL: ${parseError}`, "warn");
              // Keep polling, might be a temporary issue
            }
          }
        } catch (_) {}
      } catch (_) {
        log("[SupabaseAuth] Signin window closed by user", "warn");
        if (navTargetListener) {
          browser.webNavigation.onCreatedNavigationTarget.removeListener(navTargetListener);
        }
        // Check if they authenticated before closing
        const loggedIn = await isLoggedIn();
        log(`[SupabaseAuth] After window closed, checking auth state: ${loggedIn}`);

        return loggedIn;
      }

      if (pollCount % 5 === 0) {
        log(`[SupabaseAuth] Still waiting for authentication... (poll #${pollCount})`);
      }
    }
  } catch (e) {
    if (navTargetListener) {
      try {
        browser.webNavigation.onCreatedNavigationTarget.removeListener(navTargetListener);
      } catch (_) {}
    }
    log(`[SupabaseAuth] ensureSignedIn failed: ${e}`, "error");
    return false;
  }
}

/**
 * Ends one session at the sign-in service, best effort: `scope=local` leaves the account's other sessions (the
 * user's browser, other devices) signed in. Called with a session this device has already let go, so nothing here
 * is stored; a failure is only logged. One time limit covers both requests.
 *
 * @param {{access_token: string, refresh_token: string, expires_at: number}} session
 * @param {{supabaseUrl: string, supabaseAnonKey: string}} project - the sign-in project that issued it
 */
async function endServerSession(session, project) {
  try {
    const signal = AbortSignal.timeout(SETTINGS.authServerSignOutTimeoutMs);
    const post = (path, headers, body) => ownServerFetch(`${project.supabaseUrl}/auth/v1/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "apikey": project.supabaseAnonKey, ...headers },
      body,
      signal,
    });
    let accessToken = session.access_token;
    // The service takes only a valid access token here.
    if (needsRefresh(session)) {
      const refreshed = await post("token?grant_type=refresh_token", {}, JSON.stringify({ refresh_token: session.refresh_token }));
      if (!refreshed.ok) {
        log(`[SupabaseAuth] Server session not ended: token refresh answered ${refreshed.status}`, "warn");
        return;
      }
      accessToken = (await refreshed.json()).access_token;
    }
    const response = await post("logout?scope=local", { "Authorization": `Bearer ${accessToken}` });
    log(`[SupabaseAuth] Ending the server session answered ${response.status}`);
  } catch (e) {
    log(`[SupabaseAuth] Server session not ended: ${e}`, "warn");
  }
}

/**
 * Signs out the user: clears the stored session, then ends it at the sign-in service without waiting for that.
 * 
 * @returns {Promise<boolean>} true if signed out, false if the session could not be removed: the user is still
 *   signed in with it, so it is not ended at the sign-in service either
 */
export async function signOut() {
  try {
    log("[SupabaseAuth] Starting sign-out process");

    // Read before the clear: the session and the project that issued it (a debug mode switch changes the
    // project as soon as this returns). An unreadable setting ends nothing at the server.
    const session = await getSession();
    const project = session && await authProject().catch(() => null);

    // Clearing it closes Device Sync first (storeSession), as every account change does.
    if (!(await clearSession())) return false;
    if (project) endServerSession(session, project);

    // Sign-out deletes nothing (DS-DEVICE): the prompts, templates, history, settings and caches are this
    // device's, kept for whoever signs in next. Only the AI calls and Device Sync need an account.

    // The consent flag is the signed-out account's status (every sign-in sets it again), not data.
    try {
      await browser.storage.local.remove("tabmailConsentRequired");
    } catch (e) {
      log(`[SupabaseAuth] Consent flag cleanup failed (non-fatal): ${e}`, "error");
    }

    log("[SupabaseAuth] Sign-out complete");

    return true;
  } catch (e) {
    log(`[SupabaseAuth] signOut failed: ${e}`, "error");
    return false;
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Track re-auth state
let _reAuthInProgress = false;
let _reAuthWindowId = null;

// The refresh under way in this realm for each refresh token: callers of the same session join it.
const _refreshes = new Map();

/**
 * Reset auth state (called on extension startup).
 */
export function resetAuthState() {
  log("[SupabaseAuth] Resetting auth state");
  _reAuthInProgress = false;
  _reAuthWindowId = null;
  _refreshes.clear();
}

/**
 * Checks if an error response indicates an authentication failure.
 * 
 * @param {Response} response - Fetch response object
 * @returns {boolean} true if this looks like an auth error
 */
export function isAuthError(response) {
  return response.status === 401 || response.status === 403;
}

/**
 * Best-effort parse of backend error payload to detect structured error codes.
 * IMPORTANT: Uses response.clone() so callers can still read response body later.
 *
 * @param {Response} response
 * @returns {Promise<string|null>} e.g. "consent_required", "not_authenticated", ...
 */
async function getBackendErrorCode(response) {
  try {
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      return null;
    }
    const json = await response.clone().json();
    const code = json?.error;
    return typeof code === "string" ? code : null;
  } catch (e) {
    log(`[SupabaseAuth] Failed to parse backend error JSON: ${e}`, "warn");
    return null;
  }
}

/**
 * Handles authentication errors by checking auth state and optionally triggering re-auth.
 * 
 * @param {Response} response - The failed fetch response
 * @param {Object} options - Options
 * @param {boolean} [options.autoSignin=true] - Whether to automatically trigger signin
 * @param {boolean} [options.silent=false] - Whether to skip logging
 * @returns {Promise<boolean|null|"consent_required">} true if recovered, false if signin failed, null if feature is disabled, "consent_required" if user must complete consent
 */
export async function handleAuthError(response, { autoSignin = null, silent = false } = {}) {
  // Check user preference if not explicitly provided
  if (autoSignin === null) {
    try {
      const { authAutoReauthEnabled } = await browser.storage.local.get({
        authAutoReauthEnabled: SETTINGS.authAutoReauthEnabled
      });
      autoSignin = authAutoReauthEnabled;
    } catch (e) {
      log(`[SupabaseAuth] Failed to read authAutoReauthEnabled preference: ${e}`, "warn");
      autoSignin = SETTINGS.authAutoReauthEnabled;
    }
  }

  try {
    if (!silent) {
      log(`[SupabaseAuth] Handling potential auth error (status=${response.status})`);
    }

    // If backend explicitly says consent is required, handle it as a first-class state.
    const backendErrorCode = await getBackendErrorCode(response);
    if (backendErrorCode === "consent_required") {
      if (!silent) {
        log(`[SupabaseAuth] Backend returned consent_required`);
      }

      if (!autoSignin) {
        if (!silent) {
          log(`[SupabaseAuth] Auto-signin disabled; not opening consent page`);
        }
        return "consent_required";
      }

      const consentOk = await ensureConsentSatisfied();
      try {
        await browser.storage.local.set({ tabmailConsentRequired: !consentOk });
      } catch (e) {
        log(`[SupabaseAuth] Failed to persist tabmailConsentRequired (non-fatal): ${e}`, "warn");
      }

      if (consentOk) {
        if (!silent) {
          log(`[SupabaseAuth] Consent satisfied after consent_required error`);
        }
        return true;
      }

      if (!silent) {
        log(`[SupabaseAuth] Consent not completed; returning consent_required`);
      }
      return "consent_required";
    }

    const loggedIn = await isLoggedIn();

    if (loggedIn) {
      // User is logged in but endpoint still returned auth error
      // This means the feature requires a different subscription tier
      if (!silent) {
        log(`[SupabaseAuth] User is logged in but endpoint requires different tier - feature disabled`);
      }
      return null;
    }

    // Only the sign-in service ends a session, so a refused request asks it, with one refresh. A session it
    // renewed is tried again; one it could not be asked about stays, and no sign-in window opens for it.
    const session = await getSession();
    if (session) {
      await refreshOnce(session.refresh_token);
      const stored = await getSession();
      if (stored) {
        const renewed = stored.access_token !== session.access_token;
        if (!silent) {
          log(`[SupabaseAuth] Still signed in; the session was ${renewed ? "renewed" : "not renewed"}`);
        }
        return renewed;
      }
    }

    if (!silent) {
      log(`[SupabaseAuth] Confirmed user is not logged in`);
    }

    if (!autoSignin) {
      if (!silent) {
        log(`[SupabaseAuth] Auto-signin disabled, returning false`);
      }
      return false;
    }

    // Check if we're already doing a re-auth
    if (_reAuthInProgress) {
      if (!silent) {
        log(`[SupabaseAuth] Re-auth already in progress, waiting...`);
      }

      while (_reAuthInProgress) {
        await sleep(1000);

        // Safety check
        if (_reAuthWindowId !== null) {
          try {
            await browser.windows.get(_reAuthWindowId);
          } catch (_) {
            if (_reAuthInProgress) {
              log(`[SupabaseAuth] Re-auth window closed but flag still set - clearing stuck flag`, "warn");
              _reAuthInProgress = false;
              _reAuthWindowId = null;
              break;
            }
          }
        }
      }

      if (!_reAuthInProgress) {
        return await isLoggedIn();
      }
    }

    // Trigger re-authentication
    _reAuthInProgress = true;
    _reAuthWindowId = null;
    try {
      if (!silent) {
        log(`[SupabaseAuth] Triggering automatic re-authentication`);
      }

      const success = await ensureSignedIn();

      if (success) {
        if (!silent) {
          log(`[SupabaseAuth] Re-authentication successful`);
        }
      } else {
        if (!silent) {
          log(`[SupabaseAuth] Re-authentication failed or cancelled`);
        }
      }

      return success;
    } finally {
      _reAuthInProgress = false;
      _reAuthWindowId = null;
    }
  } catch (e) {
    if (!silent) {
      log(`[SupabaseAuth] handleAuthError failed: ${e}`, "error");
    }
    _reAuthInProgress = false;
    _reAuthWindowId = null;
    return false;
  }
}

