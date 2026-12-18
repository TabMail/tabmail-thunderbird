/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// chatConfig.js – Chat-only defaults and configuration (TB 140, MV3)

export const CHAT_SETTINGS = {
  // Chat window popup dimensions (shared across all chat window openers)
  chatWindow: {
    defaultWidth: 600,
    defaultHeight: 800,
  },
  // Streaming behavior for assistant bubbles in chat UI
  // streamMode: 'block' | 'line' | 'char'
  streamMode: 'block',
  // Delay (ms) per stream unit (line when streamMode='line', char when 'char')
  streamDelayMs: 100,
  // --- Tool bubble visuals/timing ---
  // Time (ms) to keep temporary tool bubbles visible after final reply arrives
  toolBubbleHoldMs: 600,
  // Fade-out duration (ms) for tool bubbles before removal
  toolBubbleFadeMs: 250,
  // --- Search tool configuration (chat-only) ---
  // Default lookback window in days if no explicit date range provided.
  searchDefaultDaysBack: 365,
  // For `calendar_search` with a non-empty `query` and no explicit
  // from_date/to_date: the LLM expects to find the event regardless of when it
  // occurs. A name-based search should look back 30 days and forward a year by
  // default so recurring series (and their split successors) all surface.
  calendarSearchDefaultDaysBack: 30,
  calendarSearchDefaultDaysForward: 365,
  // Use Gloda experiment for search if available.
  useGlodaSearch: true,
  // Apply date filters via Gloda's query.date unless explicitly disabled.
  glodaIgnoreDate: false,
  // Initial FTS scan settings
  ftsInitialScanEnabled: true,         // enable initial scan on install
  ftsInitialScanRetryDelayMs: 300000,  // retry delay after error (5 minutes)
  // Summary retrieval behavior for search results:
  //  - 'cache_only': search displays cached summaries only (no generation). Missing entries show a hint.
  //  - 'generate' : search will generate summaries on-demand (existing behavior).
  searchSummaryMode: 'cache_only',
  // Contacts: soft timeout (ms) for address book lookups in chat tools
  contactsQueryTimeoutMs: 100,
  // Contacts: normalize recipients by filling names from address book
  normalizeRecipientsFromContacts: true,
  // Contacts: default/max result limits for contacts_search tool
  contactsDefaultLimit: 25,
  contactsMaxLimit: 100,
  // --- Pagination (chat tools) ---
  // Inbox page size (items per page) for inbox_read tool
  inboxPageSizeDefault: 100,
  inboxPageSizeMax: 50,
  // Search page size (items per page) for email_search tool
  searchPageSizeDefault: 20,
  searchPageSizeMax: 500,
  // Calendar page size (items per page) for calendar_search tool
  calendarPageSizeDefault: 100,
  calendarPageSizeMax: 100,
  // --- Calendar helpers (chat tools) ---
  // Milliseconds in a day for date arithmetic
  msPerDay: 86400000,
  // Tolerance when matching an event by start time (ms)
  calendarEntryMatchToleranceMs: 60000,
  // Logging preview lengths for calendar search (avoid hardcoded values)
  calendarQueryLogPreviewChars: 120,
  calendarQueryLogTermsPreviewCount: 5,
  // --- Calendar creation tool ---
  // Default duration for new events when end time not provided (minutes).
  // This is the static fallback — runtime reads `defaultEventDurationMinutes`
  // from `browser.storage.local` (set via Options) and only falls back here
  // when the user hasn't customized it.
  createEventDefaultDurationMinutes: 45,
  // email_search: the best matches fetched, in the search's sort order, in
  // one request; the tool serves its pages from them.
  emailSearchMaxResults: 100,
  // memory_search with no query (a listing of the most recent conversations):
  // turns per helper request. The listing is fetched in steps of this many,
  // since Thunderbird caps one native message at 1 MiB (an over-cap reply
  // disconnects the helper).
  memoryListFetchRows: 5,
  // memory_search with a query: the best matches fetched, in one request. A
  // listing (no query) ends at as many of the most recent turns.
  memorySearchMaxResults: 100,
  // memory_search: characters shown of each turn. The helper is asked to cut
  // what it returns to this (`previewChars`), so a reply of long turns stays
  // far below the 1 MiB cap; the tool cuts nothing itself, and a helper that
  // cannot mark its cuts has its previews withheld.
  memoryPreviewChars: 400,
  // Search excerpts (email_search, memory_search) go to the model through the privacy filter, which
  // aligns each with the text it came from. The helper marks matches with these (U+0001/U+0002, which
  // the filter's deletion removes) and writes this ellipsis where it cut (native-fts ADR-NF-028).
  searchExcerptMarks: { open: "\u0001", close: "\u0002", ellipsis: "\u2026" },
  // Most ids one `readSources` request may name (the helper refuses more); a larger page is read in
  // requests of this many.
  readSourcesMaxIds: 100,
  // memory_read: the most turns it returns (the helper's own read stopped at
  // 50), and the window listed this many turns per request with the shortest
  // preview (`previewChars`) before each turn shown is read whole on its own,
  // so no reply holds many whole turns (Thunderbird caps one native message at
  // 1 MiB). A helper without previews lists them whole, fewer than it read.
  memoryReadMaxTurns: 50,
  // What a request is sent in place of a stored turn or memory row kept before masked forms (no `_masked`, a memory id
  // without the masked prefix): it may hold a value only the filter context that showed it could see.
  withheldTurnText: "(an earlier message, not available)",
  memoryReadListRows: 20,
  memoryReadListPreviewChars: 1,
  // --- FTS backend readiness retry (chat tools) ---
  // When `browser.runtime.sendMessage({type:"fts", ...})` resolves to `undefined`,
  // no listener handled the message — typically because the background has not
  // yet run `initFtsEngine()`, which attaches the command interface before it
  // connects the helper (startup race), or a hot-reload tore it down. Once it is attached, a
  // request waits in the handler while the helper connects, and gets the
  // helper's error at once while the helper is missing (#175). We poll-retry the
  // send up to this total budget before giving up and surfacing "invalid
  // response format" to the LLM.
  // 30s (was 10s): must comfortably cover a cold engine boot INCLUDING the
  // worst-case update-manifest fetch timeout (15s) + native init, so tool
  // calls ride out engine self-heal instead of giving up (2026-07-03). Since
  // #175 a page waits out the native init inside the handler instead, so this
  // budget now only has to cover the background starting up.
  ftsReadinessTimeoutMs: 30000,
  // Delay between readiness retries.
  ftsReadinessRetryDelayMs: 250,
  // Briefly recheck selection while a cold mail view or background starts.
  messageSelectionBootstrapMaxRetries: 3,
  messageSelectionBootstrapRetryDelayMs: 250,
  // --- Hotkeys ---
  // Enable opening chat via the tabOverride experiment's hotkey
  openChatHotkeyEnabled: true,
  // --- Scrolling behavior (chat window) ---
  // Consider we are at bottom if remaining scrollable space <= this threshold (in em units, scales with font size)
  // 2em ≈ 2 lines of text - feels natural for "at the bottom" detection
  stickToBottomThresholdEm: 2,
  // Frames to scroll when appending new bubbles
  scrollFramesOnAppend: 3,
  // Frames to scroll during bubble content mutation (streaming)
  scrollFramesOnMutation: 2,
  // Backup scroll delays (ms) to catch layout shifts after initial scroll
  scrollBackupDelays: [0, 50, 150, 300],
  // --- Tool collapsing behavior ---
  // Enable collapsible tool call displays (older tool calls auto-collapse)
  toolCollapseEnabled: true,
  // Minimum number of tool bubbles before auto-collapsing older ones
  toolCollapseMinCount: 2,
  // Animation duration for collapse/expand transitions (ms)
  toolCollapseAnimationMs: 200,
  // --- LLM retry behavior ---
  // Maximum retries when LLM returns empty response (typically indicates an error)
  llmEmptyResponseMaxRetries: 5,
  // --- ChatLink headless compose ---
  // When true, compose flows (new/reply/forward) show preview in chat and send
  // programmatically without opening the compose window. For ChatLink/WhatsApp users.
  headlessComposeEnabled: false,
  // --- ChatLink FSM timeout ---
  // Timeout (ms) for FSM tools awaiting user confirmation via WhatsApp.
  // After this time, the FSM session auto-cancels with a timeout message.
  // Set to 0 to disable. Default: 5 minutes (300000ms)
  chatLinkFsmTimeoutMs: 300000,
};

