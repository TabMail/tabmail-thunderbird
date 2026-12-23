# Signing out also ends the session at the sign-in service (2026-12-22)

`supabaseAuth.js::signOut` clears the stored session first, then sends `POST /auth/v1/logout?scope=local` for the
session it cleared. Nothing waits for that request and nothing it answers is stored, so signing out is as fast offline
as online.

- **`scope=local` only.** The service's default scope is `global`, which would sign the account out in the user's
  browser and on their other devices.
- **The session and its project are read before the clear.** A debug mode switch signs out and then changes the project
  (ADR-035), so the project may not be read after `signOut` returns. If the setting cannot be read, nothing is sent.
- **An expired access token is refreshed first**, because the service takes only a valid one. This refresh is the
  sign-out's own: when another refresh of the same session is running, two are sent, and either answer is fine.
- **One time limit** (`authServerSignOutTimeoutMs`) covers both requests. A failure is only logged: the user is signed
  out here, and the server session stays until it expires.
- **Not on a refused refresh.** `clearSession(from)` alone runs there: the service has already ended that session.

The sign-in window shares its session with the add-on, because the sign-in page keeps a copy in Thunderbird's own web
storage. TabMail pages opened inside Thunderbird are therefore signed out too. The user's browser has its own session
and stays signed in.

**A session write that fails is reported (#202).** `signOut` answers false when the session could not be removed: the
user is still signed in with it, so it is not ended at the service either, and the popup says "Sign-out failed".
`ensureSignedIn` answers false when the new session could not be stored: the session stored before stays the one in use.
A token refresh whose write fails changes nothing here: the service accepts the parent of the active refresh token at any
time, so the stored one still refreshes.

**No token is not "signed out".** `getAccessToken` also answers none when an expired token could not be refreshed (offline).
Every screen that asks for a sign-in takes its message from `noTokenText`: "Please sign in" only when no session is
stored, otherwise that the server could not be reached. (A chat reply that failed keeps its general text.)

**Signed in = a session is stored (#598).** Only the user's sign-out or a refusal by the sign-in service removes it. A
`/whoami` that failed, answered an error or refused the token says nothing about it:

- The toolbar icon follows the stored session: read at startup, then on `storage.onChanged` in `agent/background.js`. No
  page tells it the state.
- The popup keeps its Sign out button and says that the server could not be reached; it asks again, and checks the
  server's health again, on the window's `online` event. The settings page's plan and usage lines load again then too.
- A summary bubble without a summary (a notice, or a loading text whose summary failed) asks for it again (`tm-summary-retry`) on `online` and when a session was
  stored. The bubble does this, not the background, which sleeps while the message stays open.
- `handleAuthError` asks the sign-in service with one refresh before it may open the sign-in window. A renewed session
  sends the AI call again; one that could not be asked about fails the call; only a refused one opens the window. The 403
  backoff ends only with an answer: a server that refuses every renewed session is asked less and less often.
- A renewed session's `expires_at` counts from this computer's clock (`expires_in`), not from the service's
  `expires_at`: on a clock an hour ahead that has always passed, and pages that load again when a session is stored
  would renew it without end.
- A sign-in and a call refused for consent share one consent check (`ensureConsentSatisfied`), so one window opens.

Tests: `test/signOut.test.js`, `test/signInAccountSwitch.test.js`, `test/signedOutScreens.test.js`,
`test/backgroundSessionHost.test.js`, `test/templatePagesToken.test.js`, `test/offlineStillSignedIn.test.js`,
`test/deviceSyncFollowsAccount.test.js`.
