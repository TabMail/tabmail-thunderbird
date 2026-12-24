# Native compose smoke probes

These probes run inside actual Thunderbird compose documents. Use disposable drafts only. They require the exact initial body `COMPOSE PREVIEW SMOKE`, replace that synthetic body, and never send mail.

Reload the working add-on from `about:debugging` after changing source or probe files (Thunderbird may cache scripts), inspect its background console, then create an HTML draft. The compose modules and styles must load through the add-on’s actual registration:

```js
var smoke = await messenger.compose.beginNew({
  isPlainText: false,
  subject: 'Disposable native compose smoke',
  body: 'COMPOSE PREVIEW SMOKE'
});
```

Once the compose window has opened, return to the console and run:

```js
JSON.stringify(await messenger.scripting.executeScript({
  target: { tabId: smoke.id },
  files: ['test/manual/composePreviewSmoke.js']
}));
```

The HTML probe must return `passed: 6, total: 6`. For plaintext, create a separate draft with `isPlainText: true` and `plainTextBody: 'COMPOSE PREVIEW SMOKE'`, then run `test/manual/composePlainSmoke.js`. It must return `pass: true`. The plaintext probe exercises Disable and Enable, leaving suggestions enabled. Close both synthetic drafts and discard changes afterward.

Also inspect light/dark presentation and a wrapped mid-paragraph sentence, click Accept, press physical Tab, and use the native Undo/Redo shortcuts. Synthetic DOM event dispatch verifies the registered handler, but cannot establish physical key routing by itself.

Verified on Thunderbird Beta 156.0 on macOS: HTML probe 6/6 and plaintext probe passed; light and actual dark theme inspected; mouse acceptance and physical Tab accepted a complete formatted suggestion; native Undo/Redo restored/reapplied it. The original theme was restored afterward. The revised accent treatment was also inspected in both native themes: the source sentence has a blue underline with no fill, and inserted preview wording has a blue tint. After replacing CSS Highlight decorations with compatible range-based overlay lines, both probes passed again; native wrapped rich-text checks confirmed visible underlines, no fill, unchanged authored HTML, and underline fragments outside the body in both themes. That check established BODY separation only; it did not prove native serialization exclusion. Use the native encoder/save/reopen procedure below for that invariant. A wrapped sentence showed only its intersecting lines and same-line muted context. The long-preview scroll position and immediate caret-move/Tab ordering probes passed after an extension reload. Invoking the registered send-cleanup callback, waiting for its guard to expire, and supplying a successful synthetic correction after new input restored a visible proposal without changing the authored draft; no send was attempted. The same recovery check passed after opening and canceling inline edit immediately before cleanup, with its visibility-restoration timer still pending.

Limits: native Undo selects the replaced editable region, and Redo restores Thunderbird's command selection rather than replaying the post-accept caret adjustment. At a window narrower than Thunderbird's own compose document minimum, native chrome can clip the document (including its preview). These probes do not claim testing on every supported Thunderbird version.

### Cmd-K caret focus handoff

On macOS Beta 156.0, applying Cmd-K could leave the native body caret invisible even though typing continued to insert text. Leaving the application and returning, or focusing a compose header and then the body, restored it. A valid DOM selection, a non-transparent computed caret color, and `document.activeElement === body` were **not sufficient proof** that Gecko was painting the caret. Disabling the apply animation did not fix this reproduction.

The verified cleanup sequence in `inlineEditor.js` uses the existing instruction iframe, before removing it: keep its container transparent, make its input focusable again, focus the instruction input, restore the saved `designMode`, focus the compose content window, focus the body, then remove the popup, which shows the body caret again (`compose/preview.css` hides it while the popup is there). Restoring editing mode AFTER focusing the body is insufficient: the initial caret may paint while a subsequent mouse click into an HTML paragraph makes it disappear. The body caret remains transparent during the handoff to avoid dual carets. The native HTML transaction and its selection placement remain unchanged. Do not replace this with only a body `focus()` after removing the frame, create a second focus iframe, switch applications, or add a delayed focus-stealing timer. The apply handoff is guarded by document focus and runs synchronously while the existing execution guard suppresses popup focus-out cleanup.

Regression procedure: first generate a complete HTML draft from an empty paragraph with a separate `.moz-signature` using Cmd-K. Click into several generated paragraphs without any keyboard event or application switch, and inspect the caret across a full blink cycle. Click in blank horizontal space on the same line to keep the pointer clear of the caret; do not infer invisibility from one screenshot. Then, in a disposable HTML draft containing `Please confirm Friday.`, put the caret in the body, open Cmd-K, request a different weekday, and apply with physical Enter. Without clicking the body or switching windows, type a character and inspect the visible caret. Repeat using the clickable Edit draft action. Check that only the instruction caret is shown while Cmd-K is open, Escape returns to the body, and native Undo first removes the typed character and then restores the pre-edit draft. Repeat applications and mouse-only caret placement in the same window, including after Undo. A single flat text node is not sufficient coverage for the paragraph regression. DOM tests assert editing-mode restoration before focus, the focus-before-removal sequence, and a single existing iframe, but do not substitute for this native painter check.

When testing changed source in an already-open disposable draft, verify the loaded function contains the new implementation. Thunderbird can cache `scripting.executeScript` file sources; reloading a cached file is not evidence that the candidate was tested. Use a normal add-on reload for fresh full-session validation, or a cache-busted script URL for a narrowly scoped disposable-draft check without interrupting other open drafts.

Verified with the loaded final implementation on macOS Beta 156.0: physical Enter and clickable Edit draft both left a visible body caret after subsequent typing; only the instruction caret was visible while Cmd-K was open; Escape restored the body caret; two native Undo commands removed the typed character and then restored the pre-edit draft. This was a disposable HTML-draft check, not a claim that every Gecko version was tested.

The paragraph regression was reproduced with the exact committed pre-fix module in a disposable Beta 156.0 HTML draft. The reordered mode-before-focus module passed initial generation, repeated edits, mouse-only placement on separate paragraph lines, typing and native Undo in a clean draft. A separate plaintext draft passed apply, mouse placement, and Escape dismissal. An already-affected window did not recover merely from loading the module and applying another edit: verify prevention in a fresh compose window, and do not claim live module replacement repairs pre-existing native editor state. The regression assertions fail against the previous module (`window:off`) and pass with restoration before focus (`window:on`).

Surface refinement checked in the existing Beta 156.0 session: HTML probe 6/6; light/dark screenshots inspected; measured 8px left/right insets, 0.92 background alpha, and approximately 16.2px preview text for an 18px draft. Authored content remained unchanged. The disposable draft was discarded and the system theme restored.


### The email holds none of TabMail's styling

In a throwaway profile whose outgoing server is a test server on the same computer, write an HTML email with the add-on installed. Send it, save another as a draft, and let a third autosave; also save one after the edit box was opened and closed. Compare the HTML part of each with the same steps while the compose scripts are not registered: they must be equal. In particular, the head holds no `<style>` of TabMail and the body tag no `contenteditable` and no inline style. Resize the window: long words still wrap and the text stays inside it. Checked on Thunderbird 140.0 and 162.0.

Also let a draft autosave while the edit box is open, close the window and open the draft again: no box, a blinking cursor, and the email sent from it holds no `tm-inline-edit` and no `contenteditable`. Do the same with a draft saved that way by version 1.12.7 or earlier, and send an email while the box is open. Save a long plain text draft while the hint "Press Tab to jump" shows: the draft must not hold those words. In an email whose head has `<style>* { padding: 0 } div { display: block; color: #000 }</style>` the open box looks as it does in any other email, in the dark theme too. Checked on Thunderbird 140.0 and 162.0.

### Native serialization check

Use a fresh disposable draft after reloading the extension. Give authored text and proposed text distinct markers. Keep an unaccepted preview visible, then read both `browser.compose.getComposeDetails(tabId).plainTextBody` and the decoded text of its HTML `body` (parse with DOMParser; do not search raw HTML, because highlighted spans can split words). Both must contain the authored marker and exclude the proposal marker and action labels.

Save through Thunderbird's native Save command while the preview is still visible. Close the draft, locate that exact synthetic subject, and inspect `browser.messages.getFull(messageId)`: recursively decode every text/html MIME part with DOMParser and inspect every text/plain part. Reopen the saved message with Edit As New Message and verify its compose body contains only the authored text. Do not send it. Discard the reopened copy and move the saved disposable draft to Trash. An older autosaved copy from a pre-fix extension is not evidence for the current candidate; use a unique subject for each candidate.

Post-isolation verification on Beta 156.0: a fresh draft with an unaccepted shadow preview returned only authored text in both plainTextBody and decoded HTML from getComposeDetails. Native Save, decoded MIME inspection of Drafts and its mirrored copy, and reopening with the native Edit action all retained only authored text. The disposable draft was moved to Trash. The pre-fix direct-child preview was observed in plain-text serialization and in a saved draft, establishing a native red/green comparison; raw HTML substring searches were insufficient because highlight spans split the marker.

After an extension reload with the final registered scripts, the native six-case HTML probe passed with synchronously injected shadow styles (format preservation, undo/redo, media refusal, full initial proposal, continuation, scroll retention, and stale-caret protection). Linked extension stylesheets produced empty rule lists in the compose shadow tree; the preview CSS is therefore supplied by the compose script itself.

# Reconciliation digest heap harness

`reconMemoryHarness.mjs` runs the real folder-reconciliation digest functions over synthetic folders in plain Node and prints the peak and GC-retained heap. It is not part of `npm test`: `node --expose-gc test/manual/reconMemoryHarness.mjs [folders] [messagesPerFolder] [indexerModulePath]`. The script header explains how to compare with an older revision.

Measured 2026-10-05 on Node 24, against the add-on before the digest rewrite: 50 folders × 20,000 messages peaked 60.4 MiB above baseline (61.8 before); one 200,000-message folder peaked 79.7 MiB (135.8 before). Both runs retained the same heap after GC as before the rewrite, so the digest is transient and O(folder size).
