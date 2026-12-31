# HTML links keep their address in converted text; display surfaces show the label

Recorded 2026-10-24 (issue #162).

- **Before.** `stripHtml` / `recursiveHtmlToText` (`agent/modules/utils.js`) turned
  `<a href="https://example.com/x">label</a>` into `label`. Every caller lost the address: the agent
  (summary, action, reply, compose edit, chatlink compose), FTS indexing (`fts/bodyExtract.js`
  `extractPlainText`) and the thread bubbles. A question about a link, or a search for a URL that
  appears only as a link, found nothing.
- **Now.** A link with a non-empty href (after trimming Unicode White_Space) is written as Markdown
  `[label](address)` by `markdownLink` in `agent/modules/markdownLinks.js`, with the iOS rules
  (tabmail-ios #100, `EmailFilter.htmlToPlainText` `finishLink`): the label's whitespace collapses to
  single spaces, split by grapheme cluster as Swift's `Character.isWhitespace` does (a space carrying a
  combining or format mark drops with it; `Intl.Segmenter`); ``\ [ ] ` * _ < > ~`` in the label get a
  backslash and `&` becomes `&amp;`; in the address, Cc, Cf and White_Space code points are
  percent-encoded as UTF-8 and `\ ( ) < > ;` get a backslash. A missing, empty or whitespace-only href
  leaves the label alone; an image-only link keeps its address as `[](address)`; a hidden
  (`display:none`) link is dropped with its address, because the hidden check runs first.
- **A link inside a link.** Only the innermost link with an address is written; an outer one gives its
  text, as on iOS, which keeps one open link at a time. `recursiveHtmlToText` counts the links it wrote
  and an `A` whose children wrote one adds none.
- **Converted text is passed on as is.** `extractBodyFromParts` returns plain text; its callers
  (summary, action, reply, the reply prefilter, compose edit) used to run `stripHtml` over it again.
  Parsing converted text as HTML alters it: `&copy=2` in an address became `©=2`, a label's `\<g\>`
  and a text/plain `Bob <bob@example.com>` were eaten as tags. That second parse is deleted (#162
  review). A text/plain part holding a whole HTML document (`looksLikeHtmlDocument`, now in `utils.js`
  and shared with `fts/bodyExtract.js`) is converted inside `extractBodyFromParts` instead, so the
  agent still never gets raw HTML from one. A text/plain body now reaches the prompt with its
  entities, angle-bracketed addresses and blank lines as written.
- **Display surfaces show the label.** A thread bubble's HTML fallback converts with
  `stripHtml(html, { linkAddresses: false })`: an anchor gives its label alone and literal text the
  sender wrote, `[x](https://example.com/x)` included, stays as written. The FTS-cache bubble body and
  card snippets (`cardSnippetProvider` `_normalizeSnippet`) start from text that already has links
  written as Markdown, so they unwrap it with `unwrapMarkdownLinks` (same module), a port of iOS
  `EmailFilter.unwrapMarkdownLinks`: linear, the same one-line grammar. The
  snippet unwraps the WHOLE body (#162 review): a fixed input window cut an image-heavy newsletter's
  run of empty-label tracking links mid-address and showed raw Markdown; the scanner is linear and
  `_normalizeSnippet` already read the whole body before. On those two text surfaces Markdown link
  syntax the sender typed shows as its label too, the rule of iOS snippets (#148): the stored text
  cannot tell it from a converted link. Known limit, not fixed (#166): it is rare and display only (the opened
  message, the agent and search have the full text), and a fix needs a new stored field or a full download per
  snippet. A text/plain bubble body from the MIME path is shown as
  written. The snippet cache key (`snippet_v4:`) was NOT bumped: unwrapped snippets equal the old
  label-only ones.
- **Parity evidence.** Differential fuzz against the Swift originals (scratch scripts, not committed):
  `unwrapMarkdownLinks` identical on 200,000 link-heavy random strings; `markdownLink` identical to
  `finishLink`'s escaping on 100,000 random labels and addresses drawn from control, format,
  whitespace and Markdown punctuation code points. The first writer split labels by code point and
  differed on 1,370 of them, all a whitespace grapheme carrying a mark.
  Since #669 a link's words read `&amp;` before the backslash pairs (`markdownLinkText`), so `&amp\;` in words is `&amp;` here.
- **Not changed.** Whitespace around a link stays TB's (`see<a>x</a>.` gives `see[x](u).`); iOS adds a
  space around a link in its collapsed mode. Exact text parity is tabmail-ios #251's job (a DOM walk
  modelled on TB). Forward-only, as iOS: FTS rows indexed before this change keep the label-only text
  until the message is indexed again.
- **Quote boundaries are found on the label-only view.** An attribution can itself be a link
  (`On Monday, [Bob wrote:](mailto:bob@example.com)`), and then no quote pattern matches the converted
  line. `splitConvertedTextForQuote` (compose edit, precached reply) and `extractUserWrittenContent`
  find the boundary on `unwrapMarkdownLinks(text)` and slice the converted text at the same line, so
  both halves keep every address. This works because unwrapping never changes the line count: a link
  never spans a line break. `splitPlainTextForQuote` takes the view as `opts.detectionText`.
- **Tests.** `test/markdownLinks.test.js` (writer, unwrapper, `stripHtml` on a real jsdom DOM,
  `extractUserWrittenContent`, `extractPlainText`), `test/threadConversationLinks.test.js`,
  `test/convertedBodyConsumers.test.js` (compose edit with the real extractor: whole address, text/plain
  as written, a quote split on a link-bearing attribution and on a linked "wrote:"; a text/plain HTML
  document), the link-body cases in `test/emailReadAttachments.test.js` (tool output) and
  `test/ftsIncrementalAttachmentFlags.test.js` (stored FTS row), the summary prompt case in `test/summaryGenerator.test.js`, and the newsletter cases in
  `test/cardSnippetWakeProvider.test.js`.
- **A link's address may hold brackets in pairs.** `markdownLinkRanges` ends a web or mail address at the `)`
  that matches the link's `(`, as CommonMark does; with no such `)` before a white space, at the first `)`. The
  writer puts a backslash before every bracket, so this is for text a person, a plain-text email or the AI wrote:
  `[x](https://a.example/b(1)/c)`. Every reader takes it from there: the privacy filter judges the whole address
  and a cut never splits it, card snippets and thread bubbles show the label with nothing left over, quote
  detection reads the label, the chat draws it as one link, and `exactAddresses` leaves the whole link as written
  on a screen. The email search text doesn't use this reader. Accepted, rare: with an opening bracket that has no partner,
  text that follows the link without a space up to an outer `)` is read as part of the address. The pairing is
  one pass with its own list, linear. Tests: `test/linkAddressBrackets.test.js`.
- **An address the AI copies is read back exact.** The AI reads `Name_\(city\)` for `Name_(city)`, or
  `Name\_(city)` and `&amp;` for `&` where the address is the link's own words, and an address it writes on its
  own keeps those marks. `exactAddresses` (`markdownLinks.js`, the same rule as iOS
  `EmailFilter.exactAddresses`) undoes both sets, once from left to right, where an AI text is read for a
  screen or a draft:
  `decodedSummary`, `shownReminders` (the Reminders tab; `reminder_del` matches the model's words with
  `decodedReminders`), the precomposed reply in `compose/background.js` and `processEditJson`. A draft leaves
  as raw characters, so a Markdown link's words and address are exact there too, each only where
  `markdownLinkRanges` reads the link back whole with exactly that text (`exactLink`): the marks stay in an
  address with only a closing bracket or a real backslash, and in words that hold square brackets. On a screen a
  whole link stays as written, marks included, which show where its address ends. A real `&amp;` in an address survives (it comes as
  `&amp;amp;` in a link's words, `&amp\;` in its address). Accepted, rare, and no more than these: a backslash
  before a marked sign, or an `&amp;`, that stands in an email's plain text or in a typed draft the AI takes
  over, or that passes the rule twice, is lost. The writer keeps its escapes (Markdown needs them, the semicolon included). A stored summary or
  prepared reply stays as the AI wrote it; a draft written in the chat is stored exact. A text only a person
  typed never goes through it, but for the chat's own drawing of it (below); an edit's answer, which repeats the
  draft, does. Not covered: a task's system notification, knowledge base reminders and tasks, and the Tab
  suggestion while typing, whose answer is the person's own text. Tests: `test/exactAddresses.test.js`,
  `test/reminderBuilder.test.js`, `test/emailSelectionTooltipCallers.test.js`.
- **The chat draws links with the same reader (#669).** `renderMarkdown` (`chat/modules/markdown.js`) finds
  `[words](address)` with `markdownLinkRanges`, shows its words and opens its address, both read by `markdownLinkText`
  (`&amp;` is `&` in each, `&amp\;` a real `&amp;`, so a copied address shows what it opens), and passes the text beside the links through `exactAddresses`, so an address on its own shows
  as the email has it. The reader reads one line and ends an address at a space, while a link's words in the chat
  may run over two lines and a bracketed address (`data-tm-href`) may hold a space: it is given a copy of the text
  with stand-ins of the same length for those, and the words and the address are cut from the text itself. A link
  with no words, or with code in its address, stays text. Code is set aside before and stays as written. The chat
  draws a person's own message the same way: the message sent is what they typed, while the chat's search text and
  the knowledge base update read the drawn form (`renderToPlainText`). A stored turn is shown with each address read
  once by `exactAddresses` (`shownSnapshot`), so a reopened chat shows the email's own address too; there also
  inside code, where the open chat keeps the text as written. A stored id in a link's words has brackets of its own,
  so the reader's copy has `_` for them (`withPlainIds`, the pattern from the filter config; an id with `(` right after
  it is itself a link's words and keeps them): the stored picture holds the link, with the id in its words, and the
  search and knowledge base texts hold those words alone. `shownSnapshot` reads a value inside a link with
  `markdownLinkText`, as the open chat does, and in code as beside links. A picture stored before this keeps such a link as
  text until its turn leaves the chat. Tests: `test/chatLinkBrackets.test.js`, `test/chatStoredSnapshot.test.js`, `test/chatReopenedLinks.test.js`.
