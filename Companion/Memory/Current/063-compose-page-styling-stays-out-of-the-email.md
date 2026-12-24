# Compose page styling stays out of the email

Thunderbird sends, saves and autosaves the compose window's whole document: the head, the body tag's attributes, and elements beside the body. A `<style>` element or an inline style that TabMail adds to it reaches the recipient (#614).

- Styling of the page goes into `compose/preview.css`, which `compose/background.js` registers with `scripting.compose.registerScripts`. Thunderbird applies it as a sheet of the window (`windowUtils.addSheet`), not as part of the document, so it is in no sent email, draft or autosave. Measured on Thunderbird 140.0 and 162.0.
- `!important` in that sheet wins over the plain inline style Thunderbird's plain text editor puts on the body (`white-space: pre-wrap; width: 72ch`).
- Styling and contents of the suggestion and of the edit box go into their own shadow tree, which is not saved. An `@keyframes` rule is found only in the tree that uses it.
- The body is editable through `designMode`; it needs no `contenteditable`. Only the edit box sets it, because it turns `designMode` off while it is open, and it takes the attribute out again once `designMode` is back. On Thunderbird 140 `isContentEditable` is false with `designMode` alone, on 162 it is true: don't rely on it.
- Never write through `body.style`, not even to put a value back: the browser then writes the whole attribute anew and drops what it doesn't know, so the email loses style it brought. The cursor is hidden while the edit box is open by a `:root:has(> #tm-inline-edit) body` rule.
- Removing something before a send is not enough: drafts and autosaves are written while the user types.
- A draft can be saved at any moment, also with the edit box or a jump hint open (#618). Their elements therefore stand beside the body and are empty in the saved draft: only place and size are on them, and words such as "Press Tab to jump" are in the shadow tree, because a plain text draft holds the text of the whole document. `attachAutocomplete` takes out what such a draft still holds. Version 1.12.7 and earlier also left head styles and `data-_tm-prev-caret-color` on the body, where they had put the email's own `caret-color`: only that attribute allows touching the body's style.
- A `:host` rule loses to any normal rule of the email that fits the element (`div`, `*`), so the box's look is `!important`: for important rules the shadow tree wins.
- The clean-up works on the body, not on the attached editor: an email can hold an element with `contenteditable="true"` of its own, which is then the editor.
- Thunderbird 140 drops what stands after `</body>` when it loads a draft, 162 puts it into the body. On 140 the box is gone but the body's `contenteditable="true"` is not, so the mark is taken out whether or not a box is found. In design mode it has no effect of its own.
- An old version's layout values stay in the body's style of a draft it saved: harmless, and not told apart from the user's.

Tests: `test/autocompleteLifecycle.test.js`, "the email document holds only what the user wrote". Real check: `test/manual/README.md`, "The email holds none of TabMail's styling".
