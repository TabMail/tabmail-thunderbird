# Compose page styling stays out of the email

Thunderbird sends, saves and autosaves the compose window's whole document: the head, the body tag's attributes, and elements beside the body. A `<style>` element or an inline style that TabMail adds to it reaches the recipient (#614).

- Styling of the page goes into `compose/preview.css`, which `compose/background.js` registers with `scripting.compose.registerScripts`. Thunderbird applies it as a sheet of the window (`windowUtils.addSheet`), not as part of the document, so it is in no sent email, draft or autosave. Measured on Thunderbird 140.0 and 162.0.
- `!important` in that sheet wins over the plain inline style Thunderbird's plain text editor puts on the body (`white-space: pre-wrap; width: 72ch`).
- Styling of the suggestion and the edit box's buttons goes into their own shadow tree, which is not saved. An `@keyframes` rule is found only in the tree that uses it.
- The body is editable through `designMode`; it needs no `contenteditable`. Only the edit box sets it, because it turns `designMode` off while it is open, and it takes the attribute out again once `designMode` is back. On Thunderbird 140 `isContentEditable` is false with `designMode` alone, on 162 it is true: don't rely on it.
- Never write through `body.style`, not even to put a value back: the browser then writes the whole attribute anew and drops what it doesn't know, so the email loses style it brought. The cursor is hidden while the edit box is open by a `body:has(> #tm-inline-edit)` rule.
- Removing something before a send is not enough: drafts and autosaves are written while the user types.
- Not covered: a draft saved while the edit box is open holds the box's empty frame (#618), and one saved during a jump hint an empty, invisible element.

Tests: `test/autocompleteLifecycle.test.js`, "the email document holds only what the user wrote". Real check: `test/manual/README.md`, "The email holds none of TabMail's styling".
