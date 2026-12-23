# One knowledge-base entry is one line

An entry in the knowledge base is one markdown bullet, and every reader takes the text line by line. The chat tools that write one (`kb_add`, `reminder_add`, `task_add`, `task_edit`) therefore pass their finished entry through `entryLine` (`agent/modules/storedText.js`) right before the patch is built.

- `oneLine`: CR+LF, and every other control character, U+2028 or U+2029, becomes one space. The marks that turn the reading direction of what follows (U+202A to U+202E, U+2066 to U+2069) and the tag characters (U+E0000 to U+E007F) are dropped, because nobody sees them. Joiners, right-to-left marks and repeated spaces stay as written.
- `entryLine` also covers a hidden value that spans lines: it would bring its line breaks back when the entry is decoded. Such a value is written out on the line in place of its id, without its entry. The request filter finds and hides it again when the entry is sent.
- A hidden value that itself holds one of the dropped characters keeps it: the value is stored as it was found, under its id.
- `kb_del` reads its statement and each decoded entry as one line, so it matches one entry or none, also one stored before this rule.
- `task_add` and `task_edit` compute the content key over the line as stored.
- Entries stored before this rule stay as they are; there is no migration.

The iPhone app has the same rule (`KBPatchApplier`). Tests: `test/kbToolsStoredText.test.js`, "an entry is one line".
