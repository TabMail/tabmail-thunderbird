# JSMime (test only)

Thunderbird's own MIME and address-header parser, used by the tests as the reference for how
Thunderbird parses From, To and Cc headers (`test/helpers/tbAddressParser.js`). It is a
development dependency: `test/` is in the web-ext ignore list, so nothing here ships in the XPI.

- **Source:** `mailnews/mime/jsmime/jsmime.mjs` and `mailnews/mime/jsmime/LICENSE` in
  https://hg.mozilla.org/releases/comm-release/
- **Revision:** tag `THUNDERBIRD_161_0_RELEASE`, changeset
  `f53f287971bad7e05aaa26bbefdda84c4aa6a16e`
- **License:** MIT (`LICENSE`, copied unmodified)
- **Modified:** no. SHA-256 of `jsmime.mjs`:
  `200f67442b0b9fc4ab3f59fd2f55c75f5897a96125500af97d7d8d520cc0e3b9`
  (checked by `test/vendoredJsmime.test.js`)

The add-on supports Thunderbird 140.0 to 164.* (`manifest.json`). The parser changed after 145
(encoded words are matched only where a token starts, and folded line breaks in addresses are
unfolded). Every address header the tests use parses the same with this revision, with the file
as of Thunderbird 145 (changeset `6c235b16893a96e54c51014a7a94992cfefed627`) and with the file
as of Thunderbird 140.0esr (tag `THUNDERBIRD_140_0esr_RELEASE` in
https://hg.mozilla.org/releases/comm-esr140/, changeset
`959edee1e81280ddfadeae63de076102502927b7`). Thunderbird 162.0.1, 163.0 (beta) and 164.0a1 (nightly) share
one later file (SHA-256 `d8c2e5dd74324c8d...`): a bare CR is no longer a line break, when header lines are
split and when the message parser cuts its input into lines (RFC 5322 section 2.2); nothing else changed. Every test that uses the helper passes with that file
in place of this revision (checked 2026-12-18).

To update: replace both files with the same revision's copies, update the revision and hash
above, and re-check the expected values in the tests that use the helper.
