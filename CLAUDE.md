# TabMail Thunderbird Add-on - Claude Code Rules

> Follow the root `../CLAUDE.md` Companion Routing: read the always-loaded set once, then `rg -ni` the search-only
> surfaces (`PROJECT_MEMORY.md`, `DECISIONS.md`, `Companion/` here and at root) for the task's terms and read every hit
> in full. Update the routed document when you learn something durable.

---

## Development Rules

1. **TB 145 + MV3 only** — All code must target Thunderbird 145 API and Manifest V3.
2. **No inline code strings** — Use separate `.js` files.
3. **WebExtension API first** — Use Experiment APIs only when WebExtension API is insufficient.
4. **NEVER async `runtime.onMessage` handlers** — Breaks other listeners in Thunderbird.
5. **Clean up listeners and timers** — Always clean up on suspend/uninstall for hot-reload support.
6. **Logs, not console** — Add structured logs; never suggest using the browser console.
7. **Dark/light mode** — All CSS must respect both themes.
8. **Palette system** — All colors from `theme/palette/palette.data.json`.
9. **No fallback colors** — Theming issues must be visible, not silently degraded.
10. **Unique experiment globals** — Experiment API global names must not collide. Follow existing experiment patterns for syntax.

---

## Message Body Fetching

- **NEVER call `browser.messages.getFull()` directly** — always use `safeGetFull()` from `agent/modules/utils.js`.
- `safeGetFull()` provides: in-memory cache, native FTS lookup before IMAP, and concurrency control (`MAX_CONCURRENT_GETFULL`).
- Direct `getFull()` bypasses all of this and can starve the main thread when multiple callers compete for IMAP.
- The only place `browser.messages.getFull()` should appear is inside `safeGetFull()` itself (the final fallback).
- When `safeGetFull()` returns a synthetic result (`full.__tmSynthetic === true`), the body is already plain text in `full.body` — no MIME part traversal needed.

---

## Chat Agent Tools (Client-Side)

When creating a new client-side chat tool:

1. Create JSON schema: `../tabmail-backend/src/tools/thunderbird/<name>-v<version>.json`
2. Run `node scripts/gen-registries.mjs` in `tabmail-backend/` to regenerate the registry
3. Add to `allowed_tools` in `../tabmail-backend/src/config/systemPromptTiers.json`
4. Implement in `chat/tools/<name>.js` (export `run(args, options)`)
5. Register in `chat/tools/core.js`: import, add to `TOOL_IMPL`, add activity label in `getToolActivityLabel`

> **CRITICAL:** The version in the schema filename IS the minimum protocol version: the backend picks tools and prompts by `X-Client-Protocol` (`SETTINGS.protocolVersion` in `agent/modules/config.js`), not by the add-on's version. An add-on whose protocol is below it won't see the tool; raise `protocolVersion` in the change that handles the new schema.

---

## Testing

- Vitest with ESM, plain JavaScript, in `test/` (`npm install && npm test`); targeted suites after a change, per the root
  testing rules. Pure logic modules get tests; browser-dependent code mocks `globalThis.browser` as the existing tests do.
- `TESTS.md` lists the cases and coverage targets.
