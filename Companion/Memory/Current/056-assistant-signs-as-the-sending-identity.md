# The assistant signs an email as the identity it is sent from (#472)

Recorded 2026-11-27.

- **Defect.** The email bodies the assistant writes through a model request that carries `user_name`
  (a compose window's Cmd-K edit, the chat's new email, reply and forward, and the prepared reply)
  were signed with `getUserName`: the first identity of the first account in `accounts.list()`,
  whatever identity the email went from. A user writing from a second account got a body signed with
  the first account's name. Autocomplete was not affected: it already sends the window's From as
  `sender_info`. `getUserName` stays for what is about the user rather than a sender (chat greetings,
  check-ins, summaries, actions).
- **Which identity sends.**
  - A compose window: `compose.getComposeDetails(tabId).identityId`.
  - A compose window opened through the WebExtension API with no `identityId`
    (`compose.beginNew/beginReply/beginForward`): Thunderbird's `ComposeStartup`
    (`MsgComposeCommands.js`) takes `MailServices.accounts.defaultAccount.defaultIdentity` when the
    window has no identity and no From to match. In the API that is `accounts.getDefault()` and its
    `identities[0]`, the default identity (`accountsRead`).
  - **The default account is not necessarily the first in `accounts.list()`.**
    `nsMsgAccountManager::SetDefaultAccount` changes only the default pref and does not reorder the
    accounts (checked in comm-central source, 2026-11-27). So "first account, first identity" can
    differ from what a new window sends from.
  - The chat's `send_email` opens every window with the draft's `identityId` (#473, below): for a reply
    or forward `getIdentityForMessage(replyToId | forwardOfId)` (the message's account's identity whose
    address is the account's, else its first), for a new email the default account's default identity.
- **Fix.** `getSendingIdentity(identityId)` in `chat/modules/helpers.js` is the identity an email
  is sent from: the one the id names, or with none the default account's default identity, which is
  Thunderbird's own rule above (a `MailAccount` lists its default identity first, so that is
  `accounts.getDefault()`'s `identities[0]`). `getSenderName(identityId)` names it (full name, else
  the address before the @; when nothing resolves or a lookup fails, the placeholder "there" that
  `getUserName` also sends, never another identity's name. The request carries "there" as the
  user's name, so it does not guarantee an unsigned body). `runComposeEdit` and `buildComposeEditChat` take `identityId`:
  - the compose window's Cmd-K edit passes `details.identityId`;
  - the chat's `email_reply`, `email_forward` and `email_compose` pass the draft's `identityId` (next
    point);
  - a prepared reply (`replyGenerator.cacheReply`) passes its message's `getIdentityForMessage`.
    It is written before any window exists; a reply window Thunderbird later opens from its own Reply
    button picks the identity from the message's recipients and folder, which can differ when the
    message was sent to another identity than its account's default, or when it sits in a folder
    whose account has no identity of its own (Local Folders, a POP account's global inbox):
    Thunderbird answers that from the identity the message was addressed to, while the body is
    signed as the default account's identity.
  - **A reply window that sends under another name (#474).** The reply cache holds only replies written
    for the message's account's identity, so nothing records who signed one. (A peer's reply is taken as
    one too, though a peer that holds the message in another account signed it as that account's.) When a
    reply window opens, `cachedReplyFitsIdentity` compares the name its `identityId` signs with to the
    name that identity signs with. The same name takes the cached path as before. Another name has a
    reply written then for that window alone (`createReplyForWindow`), signed as the window's identity:
    it is not cached, not shared and not taken from a peer, and if it cannot be written the window is
    offered none. A window closed before its reply is written gets nothing stored, on this path or
    the cache-miss path: tab ids start again with Thunderbird, so the row would reach a later window.
    Opening Reply again writes it again, and a window waits up to 8 s for it (`getSuggestion`). A draft the chat staged for the window
    (`directReplace`) is always used.
- **One lookup per chat draft (#473).** The tools and `send_email` each used to look the identity up, so
  a default changed, or a lookup that failed once, in the seconds between them left the body naming one
  identity and the window sending from another. `draftIdentityId(composeDraft)` (`chat/modules/helpers.js`)
  now looks it up once, before the body is written; the tools keep it on `ctx.composeDraft.identityId`,
  and the preview's From and every window the send step opens read it from there. A forward whose
  message's account has no identity takes the default account's default identity, by name: a window
  opened with none on a saved draft would take the draft's own. A reply with none keeps `""` and is
  signed as the default identity: Thunderbird chooses its identity from the addresses the message was
  sent to, and naming the default would override that better choice. So in that one case (a message in
  Local Folders, say) the body can still name another identity than the window's, and the preview shows
  no From line.
- **From switched during a Cmd-K edit (#473).** When the answer arrives, `compose/background.js` reads the
  window's identity again. If it signs with another name, the same edit is asked again as that identity
  before anything reaches the draft, once per change; the same name keeps the answer. Words typed meanwhile
  win as for any edit: the editor refuses an answer to an older draft. From switched after the edit is
  applied changes nothing: the text is the user's by then.
- **Same cause, same fix, in the chat's send step (`chat/fsm/emailCompose.js`).** It read
  `accounts.list()[0].identities[0]` twice more where the sending identity is meant:
  - the preview's From line shows the identity the window opens with;
  - the HTML or plain-text choice: every desktop `beginNew`, `beginReply` and `beginForward`
    (`runStateSendEmail`) forced `isPlainText` from the first identity's `composeHtml`. It now gives
    none, and
    Thunderbird composes as the identity the window sends from prefers: `ext-compose.js`
    `openComposeWindow` leaves the format `Default` when neither `isPlainText` nor a body is given,
    and `nsMsgCompose::Initialize` passes the window's identity to
    `nsMsgComposeService::DetermineComposeHTML`, which reads its `composeHtml` (comm-central source,
    checked 2026-11-27). This also holds for a reply Thunderbird picks the identity for itself. The
    draft's body reaches the window either way: a reply's through the reply cache, a new email's or
    forward's through `activePrecompose:<tab>`, both inserted by the compose content script.
  - the headless send step (`runStateSendEmailHeadless`) keeps the first identity's format,
    unchanged: its body writer `setComposeBody` (chatlink/modules/compose.js) sets only
    `plainTextBody`, which Thunderbird 145's `setComposeDetails` drops for an HTML window, so
    letting the identity choose HTML there would send without the body. The path is dormant
    (`headlessComposeEnabled` is false, and ChatLink is retired: its service no longer runs), so
    it is not maintained.
- **Tests.** `test/preparedReplyIdentity.test.js` (#474: the real compose tracker and reply generator, one
  window per kind of identity), `test/assistantSignsAsSender.test.js` (the first account is never the sender, so a name
  taken from it fails every case; for the chat the real send step then opens the window, which must
  send from the identity the body is signed as, also when the settings change while it is written; an unresolved or failed lookup, or an identity with
  neither name nor address, sends "there"; a retried edit keeps the name), `test/composeInlineRecovery.test.js` (a new, reply and forward
  window's edit is asked for signed as the identity that window sends from, and again when From is switched to
  another name meanwhile), and `test/chatComposeSendingIdentity.test.js` (the
  preview's From, a nameless identity's by its address alone, none when it cannot be read, and each desktop window's format under
  a fake of Thunderbird's own format rule, with the first account always preferring the other
  format, the draft's body staged for it, and a draft with no identity opened with none rather than an
  empty one).
