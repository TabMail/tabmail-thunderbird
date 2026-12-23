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
The template pages and the chat's share take their message from `noTokenText`: "Please sign in" only when no session is
stored, otherwise that the server could not be reached.

Tests: `test/signOut.test.js`, `test/signInAccountSwitch.test.js`, `test/signedOutScreens.test.js`,
`test/backgroundSessionHost.test.js`, `test/templatePagesToken.test.js`.
