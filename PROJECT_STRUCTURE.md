# TabMail Thunderbird Add-on - Project Structure

> The shape of the add-on. File-level detail lives in the code and the sub-component docs below.

An MV3 WebExtension for Thunderbird 145, plain JavaScript ES modules with no build step; `manifest.json` is the version's
source of truth. Experiment APIs are used only where the WebExtension API falls short. Local data stays on the device:
the full-text index lives in the native helper (`tabmail-native-fts`), caches in IndexedDB.

## Top level

| Path | What it holds |
|---|---|
| `agent/` | The background agent: message processing, the LLM calls, auth, storage, and its experiments |
| `chat/` | The chat window, its tools (`chat/tools/`, registry `core.js`), the action state machines (`fsm/`), bundled pdf.js |
| `compose/` | Compose enhancements: autocomplete, AI edits with diff and undo |
| `fts/` | Full-text and semantic search: the indexers, the native bridge and its compatibility policy, maintenance |
| `theme/` | Theming and rendering; `theme/palette/palette.data.json` is every colour's single source |
| `config/`, `prompts/`, `templates/`, `welcome/`, `popup/`, `gui/`, `updates/` | Settings, prompt and template pages, onboarding, the action popup, GUI tweaks, the update bar |
| `chatlink/` | The retired WhatsApp bridge |
| `installer/` | Launcher sources the release build compiles (not in the XPI) |
| `scripts/` | Release checks (tag, artifacts, XPI contents against the tag's files) and developer tools (not in the XPI) |
| `.github/workflows/build-unsigned.yml` | The release build on a `vX.Y.Z` tag: the XPI and unsigned launchers, attested (ADR-034) |
| `test/` | Vitest suites (not in the XPI) |

`web-ext-config.mjs` decides what stays out of the XPI; `scripts/check-xpi-contents.mjs` enforces it.

## Background script load order

From `manifest.json`: `updates/`, `theme/`, `agent/`, `compose/`, then `chat/` background scripts.

## Sub-component docs

[chat/ARCHITECTURE.md](chat/ARCHITECTURE.md) (chat, tools, FSM) · [agent/ARCHITECTURE.md](agent/ARCHITECTURE.md) (agent
modules and pipeline) · [theme/README.md](theme/README.md), [theme/README_ARCHITECTURE.md](theme/README_ARCHITECTURE.md),
[theme/palette/README.md](theme/palette/README.md) (theming and palette) · [fts/README.md](fts/README.md) (FTS engine).
