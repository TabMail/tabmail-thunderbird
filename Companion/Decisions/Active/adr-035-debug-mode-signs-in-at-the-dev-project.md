# ADR-035: Debug Mode Signs In at the Dev Project

**Date:** 2026-12-14
**Status:** Accepted

**Context:** Debug mode used to move only the servers (the backend, Device Sync and the template marketplace) to the
development hosts, while sign-in stayed on the production project. The development environment now has its own
sign-in project, whose servers refuse production tokens, and production's servers refuse its tokens.

**Decision:**
- Debug mode moves the servers to `tabmail.dev` and the sign-in to the dev project: the sign-in, consent and done
  pages on the dev site, and token refreshes at the dev project with its publishable key (`authProject()`).
- A session belongs to the project that issued it, and its tokens are never sent to the other project:
  - turning debug mode on or off signs out first, and the change is not made when the sign-out cannot clear the stored
    session (the options page);
  - a refresh reads the project once, before its retries;
  - a refresh whose read of the setting fails sends nothing and keeps the session (the server addresses keep their
    earlier fallback to production on a failed read).
- The setting is stored as `debugModeDevProject`, not the earlier `debugMode`. An install that had debug mode on holds
  a production session, so the new key starts every install with debug mode off once.

**Consequences:**
- Turning debug mode on or off signs the user out, and a developer signs in again in the other environment.
- A developer whose debug mode was on finds it off after the update and turns it on again.
- Dev sign-in is by email code only.
