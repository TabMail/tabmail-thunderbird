# Token refresh has a per-attempt deadline; a stalled refresh must never wedge the AI queue

Issue #55 (TB 1.7.8, TB 155): after a temporary connectivity loss the process-message queue sat at
`inFlight=5` for over an hour. The uncovered wait was **pre-SSE**: `llm.js::sendChatCompletions`
awaits `getAccessToken()` *before* arming its 15 s connect timer, and
`supabaseAuth.js::refreshAccessToken` issued its `fetch` with no signal and no deadline. Every
concurrent caller then parked on the shared `_refreshInProgress` promise, with zero timers armed, and
neither the connect timer nor the SSE inactivity watchdog (`readSSEStream`, 10 s silence) could
ever fire. A later fresh-token probe succeeding is **not** evidence the original waiters completed.

## The fix (PR for #55)

- `SETTINGS.authTokenRefreshTimeoutMs` (15 s, next to `authTokenRefreshRetries`) bounds **each**
  refresh HTTP attempt. The `AbortController` is armed before `fetch` and cleared in `finally`, so
  the deadline covers connect, headers **and** `response.json()` on both the error and success
  branches. Do not clear it at headers: a body that never arrives is the same wedge.
- Expiry aborts the fetch itself, which lands in the existing `catch` as `REFRESH_NETWORK_ERROR`
  (transient). Nothing new: the bounded retry loop terminates, an all-transient exhaustion **keeps
  the stored session**, `getAccessToken`'s `finally` clears `_refreshInProgress`, all waiters settle
  `null`, `sendChat` returns `null` and releases its semaphore slot, and the queue item stays
  queued for retry. A timeout is never turned into sign-out, session deletion, or a dropped message.
- A refused session (retries through backoff, then cleared) is described under "Since #573".

## Test

`test/supabaseAuthRefreshTimeout.test.js` (fake timers): stall at connect / stall in body with five
concurrent waiters, per-attempt signal actually aborted, session preserved, zero leaked timers,
healthy refresh afterwards; refused sessions cleared, every other failed answer keeps the session; downstream `sendChat` with
`maxAgentWorkers: 1` unwinds and the next call proceeds. Red on pre-fix code (waiters never settle).

## Since #201/#203: one refresh per session, and the answer is the stored session

`_refreshInProgress` (one shared promise whose result was the token) is replaced by `_refreshes`, a
map from refresh token to its refresh under way (`refreshOnce`). A refresh answers nothing; when it
settles, every waiter reads the stored session again and answers its token if valid, or null. The
deadline above is unchanged and still bounds every waiter. One consequence for the timeout test: a
caller waiting on a timed-out refresh now gets a newer session stored meanwhile, not null. Rule and
rationale: ADR-028, "The stored session is the only truth".

## Since #573: only a refused session signs out, and a session is renewed daily

- `refreshAccessToken` answers `null` (session refused, cleared after the retries) only for **400 with an
  `error_code`**: that is how the sign-in service refuses a refresh token (`refresh_token_not_found`,
  `refresh_token_already_used`, `session_expired`, `user_banned`, ...). Every other answer is
  `REFRESH_NETWORK_ERROR` and keeps the session: 429 is a rate limit, 409 simultaneous refreshes, 401 the gateway
  refusing the public key, 403 a proxy or firewall. Before, every 4xx signed the user out.
- `initSessionRenewal` (background page) sets the alarm `tabmail-session-renewal`: first
  `authSessionRenewalFirstMinutes` after Thunderbird starts, then every `authSessionRenewalMinutes`. The sign-in
  service ends sessions left unused; with AI and Device Sync off nothing else refreshes the token. The alarm is
  created only when missing, because the background page loads again after every suspend. Tests:
  `sessionRenewal.test.js`, and the refused and kept answers in `supabaseAuthRefreshTimeout.test.js`.

## Since #600: one refresh at a time in the whole add-on

`_refreshes` joins callers inside one page only. The background and every open page run their own copy of
`supabaseAuth.js`, so each sent the same refresh token at the same moment; the sign-in service takes a refresh token
once and forgives a second use for about 10 seconds. Each attempt now runs inside the browser lock
`tabmail-session-renewal` (`navigator.locks`) and first reads the stored session again: when it is no longer the one
to refresh, nothing is sent. A page that finds the lock taken (`ifAvailable`) waits for it, and when the session is
still the old one then, that attempt failed for both: it backs off and tries again like the page that sent it. So slow
attempts never add up across pages, and the whole refresh takes as long as one page alone. The backoff is outside the
lock. A holder is bounded by the deadline above plus the store of the session.

Measured in Thunderbird 140.0 and 162 (headless, a throwaway profile, a test add-on with a background and two pages):
one request for all three, also when it fails; a page closed while it holds the lock frees it at once.
Tests: `oneSessionRenewal.test.js`. `createRealm` gives each realm its own locks; realms given the same `createLocks()`
are pages of one Thunderbird.

## Not changed

Heartbeat/SSE behaviour, the queue, the non-SSE JSON-body branch in `sendChatCompletions` (which
clears its connect timer at headers and can still stall in `response.json()`) — the last is a known
secondary gap recorded on #55, not part of this fix.
