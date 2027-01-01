# ADR-030: The Stored Chat Turns' One Writer Is an In-Memory Chain

**Status:** Accepted (2026-11-08). Issue #263. Supersedes
[ADR-029](../Superseded/adr-029-chat-turns-one-writer-queue.md).

## Context

ADR-029 fixed Clear All coming back with the chat window open (#252) with two things: every change
to `chat_turns` is an operation on the stored list rather than a whole array, and one background
module applies them. Around that it built a persisted queue on the `messageProcessorQueue` pattern:
`chat_turns_pending` saved before a change was accepted and restored at load, a retry timer and the
alarm `tabmail-chat-turns-retry`, an admission cap (`maxQueued`), a read time limit, a bounded caller
wait with a `queued` reply and a `CHANGE_UNCONFIRMED` refusal, and every reader merging the saved
queue (`loadTurns`). That was 260 lines of module and about 2,150 lines of tests and fault harness.

The fix for #252 is the operations and the single writer. The persisted queue only adds that a
change in flight survives a restart, which the FTS pending queue deliberately does not offer either:
its pending updates are not kept across a restart.

## Decision

- **Keep:** the operations (`clear`, `remove`, `keepFrom`, `update`, `append`; pure
  `persistentChatStore.applyTurnsOperation`), pages sending them as `chat-turns-change` messages
  (`changeTurns`), the background's own writers calling `enqueueTurnsChange`, `requireTaken` on
  every reply, and `chat/modules/storedTurnsQueue.js` as the only writer of `chat_turns` (in
  `_apply`), loaded only by the background.
- **Replace the queue with one in-memory promise chain.** Each change waits for the one before it,
  then reads the stored turns, applies the operation, writes, and answers `{ applied: true,
  removed }`; a failed read or write answers `{ applied: false, error }` and the chain goes on to
  the next change. The caller waits for its own change, with no time limit.
- **Delete:** `chat_turns_pending` and its restore, the retry timer and alarm, `maxQueued`, the read
  time limit, the `queued` and `CHANGE_UNCONFIRMED` replies, the change id, the queue merge in
  `loadTurns`, `CHAT_SETTINGS.turnsQueue`, and their tests (the fault suite and the seeded fuzzer).
- **The retired key** `chat_turns_pending` (shipped in 1.11.x, normally `[]`) is removed once by the
  chat store's migration v3 (`chat_turns_migration_v3`), the existing one-time migration pattern.

## Consequences

- A Clear All is never undone by an older copy: no page writes a whole list, and changes apply one
  at a time in the order they reach the background.
- A change in flight when Thunderbird quits or the background unloads mid-write is lost and, if its
  caller is still there, reported to it as failed; the user repeats it. A change still in the 1.11.x
  saved queue at upgrade is dropped the same way.
- Chat History's Delete Old no longer says "queued for removal": it says what it deleted, or that it
  failed.
- A storage read that never settles holds every later change (there is no read limit any more);
  `browser.storage.local` has no known hang, and a background restart clears it.
- The census (`test/chatTurnsSingleWriter.test.js`) now covers `chat_turns` only; the rule that only
  the background loads the writer stays, since a second loader would be a second chain.

## Amendment 2026-11-09: what a removed turn owns goes with it (#256, #257)

Two stores hold things a turn owns: its thinking (IndexedDB, `thinking:<turn id>`) and its message
references in the chat window's id map (`chat_id_map`, counted per turn from `_refs`). The budget
eviction in the open window cleaned both up for the turns it evicted; Chat History's Delete Old
cleaned up neither (#256), and a window open during a Clear All saved its whole id map back
afterwards (#257).

- **Thinking follows the stored turn.** The writer (`_apply`) removes the stored thinking of every
  turn the change removes, including those the budget drops to fit an append
  (`applyTurnsOperation` returns them as `gone`), after the write. A failed thinking removal is
  logged and the change still answers applied. The window's own `removeThinking` calls on eviction
  are deleted: the stored turns are what the model's context reads, so their thinking lasts exactly
  as long as they do.
- **The id map holds the stored turns' references, decided when the window opens.** The id map
  belongs to the open chat window, which keeps the references of every turn it shows, removed or
  not, so a shown reference never comes to name another message. Each window start rebuilds the
  reference counts from the stored turns it loaded (`buildRefCounts`, step 3c of
  `initAndGreetUser`) and frees every id none of them references. References of turns removed
  while no window was open, or saved back by a window that was open during a Delete Old or Clear
  All, are released at the next open.
- **Not done:** the window is not told of a Clear All, so the map and metadata it saves afterwards
  stay in storage until the chat window next opens. Nothing reads them before then; the window's
  start releases the references, and a knowledge-base cursor naming a removed turn already reads
  as "every turn", the state a budget eviction leaves. The fix at the cause, one owner for the
  references (the writer releases a removed turn's ids in the same change, and the window saves
  only the ids it adds or releases, never its whole map), is #283.
- **Accepted limitation (2026-11-09): leftover thinking (#284).** Thinking can still be left behind: by a
  Delete Old before this change, by an answer whose turn fails to store (its thinking is saved
  first), and by the background unloading between a change's write and its thinking removal.
  Nothing reads it, as no stored turn names it, and Clear All removes it. No start-time sweep of
  thinking no stored turn names is run.

## Amendment 2026-12-31: an open window frees no number (#681)

The amendment above let the open window free the numbers of the turns its budget evicted. A request
is built from the stored turns before the new message is stored, so the evicted turn's text was still
in that request while its numbers were free: the next search in the same request took one, and the old
text then named the new email. The same held for a scheduled task's result arriving during a request.

- **Numbers are freed only when the chat window opens** (`freeUnreferencedIds`, step 3d of
  `initAndGreetUser`): every id no stored turn references. While a window is open its numbers only
  grow; after the next open the stored map names no more items than before this change.
- **The stored turns are trimmed first** (`_trimStoredTurns`, step 3c: trailing greetings, the budget),
  so the numbers of dropped turns go in the same sweep, before the system prompt or anything else is
  given a number. Before, the start freed them after the system prompt's reminders had theirs.
- **The reference counts are gone** (`refCounts`, `registerTurnRefs`, `unregisterTurnRefs`,
  `cleanupEvictedIds`): only the freeing in an open window read them. A `refCounts` field in an older
  stored map is ignored and leaves with the next save. The map is saved where it changes: a new number,
  the freeing at the open, and a moved email's new id (`remapUniqueId`).
- **Clear All or a session break in an open window** changes no number. The next request is built from
  the stored turns, so it holds no cleared turn; an earlier session's turns keep their numbers for as
  long as requests carry them.

## Amendment 2026-12-31: a dropped number is not given again (#688)

The opening gave the numbers it dropped to the next items. An answer's saved reasoning can name an item by its
number, stays as long as its turn and is sent again with it, but `_refs` holds only the numbers in the turn's own
texts. So after a reopening the old reasoning could name a new email.

- **A new item always gets the stored counter's next number** (`nextNumericId`, which only grows). The opening still
  drops every number no stored turn references, so the map stays as small as before, but `freeIds` is gone: a
  dropped number names nothing. The list an older version stored is not read, and leaves with the next save.
- **The same for numbers a background run would bring along** (`mergeIdMapFromHeadless`; no sender brings any today):
  one this chat already gave, dropped or not, is replaced by a new one.
- **A number given twice before this change** keeps both meanings until the older turns leave the chat.
- **Reading the numbers out of the reasoning** and keeping them was not done: it is free text, so it would be a guess.
- **Clear All** removes the turns with their reasoning, the map and the counter; a chat opened after it starts at 1.
  A window open meanwhile goes on with its own map and counter and stores them with its next new number and when it closes.

## Amendment 2026-12-31: an item link whose target is stored as an id

A stored answer can hold the target of an item link (`[Email](N)`, `[Template](N)`) as an id with its entry, like any other value. Its
picture then had no link to the email, or a template's link without its name, and its `_refs` missed the number.

- **`withItemNumbers`** (`chat/modules/storedSnapshot.js`) gives the text both are made from: the number in place of the
  id, only as the whole target of an `[Email]` or `[Template]` link, only for a plain number,
  and only while this chat's map holds it. It asks the map itself.
- **The stored text and its entries stay as they are**, so later requests and the chat's search get what they got before.
- **Only the chat's own answers.** A task's result has numbers of its own, which the chat's map doesn't know.
- **Contacts and events** are linked by two numbers (`[Event](1:2)`), which stay as stored; a single number opens neither.
- **An answer stored before this** keeps its picture and its list.
- **The one-time count at the start** (step 3b of `initAndGreetUser`) fills in only the lists that are missing: a list
  made again from the stored text would lose the number.

## Amendment 2026-12-31: a tool's answer names an item by its number or not at all

Archive, delete, move to inbox, forward, reply, contact add, edit and delete and the template tools name an item (a
contact's address book too) they can't do something to by the number the chat gave it, or say only that it didn't work.
The tool writes the item's ID on a line of its own (`idLine` in `chat/modules/idTranslator.js`) or in a field
(`template_id`), and the number swap puts the number there, a new one for an item that had none. `idLine` also carries
an ID with a line break. Thunderbird's running number of a message is not in these answers: it can be the chat's number
of another email. What the error says when an email can't be opened or moved, or a contact can't be saved, changed or
deleted, goes to the log; the assistant gets a fixed sentence. What the user sees is written apart from that
(`askBeforeSaving`'s `done` and `failed`).
