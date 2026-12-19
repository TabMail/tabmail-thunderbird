/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// privacyFilterConfig.test.js - the privacy filter's config keeps the placeholder format's fixed points, and a config
// that breaks one is refused rather than replaced by built-in values. The edits are iOS PrivacyFilterConfigTests's, one
// for one, against the same config bytes.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decodeConfig, unheldEndLookAhead } from "../agent/modules/privacyFilter/config.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(HERE, "../agent/modules/privacyFilter/privacy-filter-config.json");
const configText = () => fs.readFileSync(CONFIG_PATH, "utf8");

// [problem, original text, edited text]: each edit breaks exactly the field its problem names.
const BROKEN = [
  [
    "id length",
    "\"length\": 10",
    "\"length\": 11"
  ],
  [
    "id length",
    "\"length\": 10",
    "\"length\": 9"
  ],
  [
    "id alphabet",
    "\"alphabet\": \"0123456789abcdefghjkmnpqrstvwxyz\"",
    "\"alphabet\": \"0123456789abcdefghijkmnpqrstvwxyz\""
  ],
  [
    "id alphabet",
    "\"alphabet\": \"0123456789abcdefghjkmnpqrstvwxyz\"",
    "\"alphabet\": \"0123456789abcdefghjkmnpqrstvwxy\""
  ],
  [
    "id alphabet",
    "\"alphabet\": \"0123456789abcdefghjkmnpqrstvwxyz\"",
    "\"alphabet\": \"0123456789ABCDEFGHJKMNPQRSTVWXYZ\""
  ],
  [
    "id alphabet",
    "\"alphabet\": \"0123456789abcdefghjkmnpqrstvwxyz\"",
    "\"alphabet\": \"1023456789abcdefghjkmnpqrstvwxyz\""
  ],
  [
    "id shaped alphabet",
    "\"shapedAlphabet\": \"abcdefghijklmnopqrstuvwxyz0123456789\"",
    "\"shapedAlphabet\": \"abcdefghijklmnopqrstuvwxyz012345678\""
  ],
  [
    "id shaped alphabet",
    "\"shapedAlphabet\": \"abcdefghijklmnopqrstuvwxyz0123456789\"",
    "\"shapedAlphabet\": \"aabcdefghijklmnopqrstuvwxyz0123456789\""
  ],
  [
    "id shaped alphabet",
    "\"shapedAlphabet\": \"abcdefghijklmnopqrstuvwxyz0123456789\"",
    "\"shapedAlphabet\": \"abcdefghijklmnopqrstuvwxyz0123456789A\""
  ],
  [
    "site characters",
    "\"characters\": \"abcdefghijklmnopqrstuvwxyz0123456789-\"",
    "\"characters\": \"abcdefghijklmnopqrstuvwxyz0123456789_\""
  ],
  [
    "context bound",
    "\"maximumEntries\": 4096",
    "\"maximumEntries\": 0"
  ],
  [
    "context bound",
    "\"maximumBytes\": 393216",
    "\"maximumBytes\": 0"
  ],
  [
    "tool source bounds",
    "\"excerptSourceMaximumUnits\": 30000",
    "\"excerptSourceMaximumUnits\": 0"
  ],
  [
    "tool source bounds",
    "\"webReadMaximumBytes\": 400000",
    "\"webReadMaximumBytes\": 0"
  ],
  [
    "tool source bounds",
    "\"webReadMaximumUnits\": 100000",
    "\"webReadMaximumUnits\": 0"
  ],
  [
    "kind spelling",
    "\"CODE\", \"LINK\"",
    "\"Code\", \"LINK\""
  ],
  [
    "kind spelling",
    "\"CODE\", \"LINK\"",
    "\"CODE\", \"\", \"LINK\""
  ],
  [
    "kind spelling",
    "\"CODE\", \"LINK\"",
    "\"COD\\u0301E\", \"LINK\""
  ],
  [
    "kinds",
    "\"CODE\", \"LINK\"",
    "\"CODE\", \"CODE\", \"LINK\""
  ],
  [
    "site kind",
    "\"siteKind\": \"LINK\"",
    "\"siteKind\": \"URL\""
  ],
  [
    "literal kind",
    "\"literalKind\": \"TEXT\"",
    "\"literalKind\": \"QUOTE\""
  ],
  [
    "literal kind",
    "\"literalKind\": \"TEXT\"",
    "\"literalKind\": \"LINK\""
  ],
  [
    "overlap order",
    "\"overlapOrder\": [\"CARD\"",
    "\"overlapOrder\": [\"TEXT\", \"CARD\""
  ],
  [
    "detection kinds",
    "\"code\": {\n      \"kind\": \"CODE\"",
    "\"code\": {\n      \"kind\": \"TEXT\""
  ],
  [
    "detection kinds",
    "\"password\": {\n      \"kind\": \"PASSWORD\"",
    "\"password\": {\n      \"kind\": \"TEXT\""
  ],
  [
    "site characters",
    "\"characters\": \"abcdefghijklmnopqrstuvwxyz0123456789-\"",
    "\"characters\": \"abcdefghijklmnopqrstuvwxyz0123456789-.\""
  ],
  [
    "site characters",
    "\"characters\": \"abcdefghijklmnopqrstuvwxyz0123456789-\"",
    "\"characters\": \"abcdefghijklmnopqrstuvwxyz0123456789\""
  ],
  [
    "site characters",
    "\"characters\": \"abcdefghijklmnopqrstuvwxyz0123456789-\"",
    "\"characters\": \"abcdefghijklmnopqrstuvwxyz0123456789-]\""
  ],
  [
    "site characters",
    "\"characters\": \"abcdefghijklmnopqrstuvwxyz0123456789-\"",
    "\"characters\": \"abcdefghijklmnopqrstuvwxyz0123456789-_\""
  ],
  [
    "site characters",
    "\"characters\": \"abcdefghijklmnopqrstuvwxyz0123456789-\"",
    "\"characters\": \"\""
  ],
  [
    "site characters",
    "\"characters\": \"abcdefghijklmnopqrstuvwxyz0123456789-\"",
    "\"characters\": \"abcdefghijklmnopqrstuvwxyz0123456789--\""
  ],
  [
    "site label length",
    "\"maximumLabelLength\": 63",
    "\"maximumLabelLength\": 64"
  ],
  [
    "site label length",
    "\"maximumLabelLength\": 63",
    "\"maximumLabelLength\": 0"
  ],
  [
    "deletion ranges",
    "[127, 127]",
    "[127]"
  ],
  [
    "deletion ranges",
    "[127, 127]",
    "[127, 55296]"
  ],
  [
    "deletion ranges",
    "[127, 127]",
    "[127, 126]"
  ],
  [
    "detection ranges",
    "\"candidateEndRanges\": [[0, 31]",
    "\"candidateEndRanges\": [[31, 0]"
  ],
  [
    "detection ranges",
    "[917504, 921599]",
    "[917504, 1114112]"
  ],
  [
    "detection ranges",
    "[65533, 65533]",
    "[55296, 55296]"
  ],
  [
    "detection ranges",
    "[65533, 65533]",
    "[55295, 57344]"
  ],
  [
    "detection ranges",
    "\"whitespaceRanges\": [[9, 13]",
    "\"whitespaceRanges\": [[9]"
  ],
  [
    "link schemes",
    "\"schemes\": [\"http\", \"https\"]",
    "\"schemes\": []"
  ],
  [
    "link schemes",
    "\"mailtoScheme\": \"mailto\"",
    "\"mailtoScheme\": \"\""
  ],
  [
    "link bracket pairs",
    "\"bracketPairs\": [\"()\", \"[]\"",
    "\"bracketPairs\": [\"(\", \"[]\""
  ],
  [
    "link names case",
    "\"token\", \"code\", \"otp\"",
    "\"Token\", \"code\", \"otp\""
  ],
  [
    "link names case",
    "\"login\", \"signin\"",
    "\"Login\", \"signin\""
  ],
  [
    "link identifier minimum",
    "\"mixedIdentifierMinimum\": 20",
    "\"mixedIdentifierMinimum\": 0"
  ],
  [
    "link identifier minimum",
    "\"hexIdentifierMinimum\": 8",
    "\"hexIdentifierMinimum\": 0"
  ],
  [
    "undecodable",
    "\"mailtoScheme\": \"mailto\",",
    ""
  ],
  [
    "link schemes",
    "\"schemes\": [\"http\", \"https\"]",
    "\"schemes\": [\"http\", \"HTTPS\"]"
  ],
  [
    "link schemes",
    "\"mailtoScheme\": \"mailto\"",
    "\"mailtoScheme\": \"Mailto\""
  ],
  [
    "link bracket pairs",
    "\"bracketPairs\": [\"()\", \"[]\"",
    "\"bracketPairs\": [\"()\", \"[\\uD83D\\uDE00\""
  ],
  [
    "link identifier characters",
    "\"hexCharacters\": \"0123456789abcdefABCDEF\"",
    "\"hexCharacters\": \"\""
  ],
  [
    "link identifier characters",
    "\"identifierPieceSeparators\": \"-_\"",
    "\"identifierPieceSeparators\": \"-_.\""
  ],
  [
    "detection ranges",
    "\"readThroughRanges\": [[173, 173]",
    "\"readThroughRanges\": [[10, 10], [173, 173]"
  ],
  [
    "link characters",
    "\"trailingPunctuation\": \".,;:!?'",
    "\"trailingPunctuation\": \".,;:!?'\\uD83D\\uDE00"
  ],
  [
    "link characters",
    "\"mailtoAddressSeparator\": \",\"",
    "\"mailtoAddressSeparator\": \",;\""
  ],
  [
    "link characters",
    "\"emailDomainCharacters\": ",
    "\"emailDomainCharacters\": \"\", \"unused\": "
  ],
  [
    "link identifier characters",
    "\"identifierCharacters\": ",
    "\"identifierCharacters\": \"\", \"unused\": "
  ],
  [
    "link names",
    "\"parameterNames\": [",
    "\"parameterNames\": [\"\","
  ],
  [
    "link names",
    "\"authWords\": [",
    "\"authWords\": [\"sign-\","
  ],
  [
    "link entities",
    "\"ampersandEntities\": [\"&amp;\"",
    "\"ampersandEntities\": [\"amp;\""
  ],
  [
    "detection ranges",
    "\"whitespaceRanges\": [[9, 13]",
    "\"whitespaceRanges\": [[9, 13], [917504, 917504]"
  ],
  [
    "link schemes",
    "\"schemes\": [\"http\", \"https\"]",
    "\"schemes\": [\"http\", \"\"]"
  ],
  [
    "link schemes",
    "\"schemes\": [\"http\", \"https\"]",
    "\"schemes\": [\"http\", \"https:\"]"
  ],
  [
    "link bracket pairs",
    "\"bracketPairs\": [\"()\", \"[]\"",
    "\"bracketPairs\": [], \"unused\": [\"()\", \"[]\""
  ],
  [
    "link characters",
    "\"trailingPunctuation\": \".,;:",
    "\"trailingPunctuation\": \"\", \"unused\": \".,;:"
  ],
  [
    "link characters",
    "\"endCharacters\": ",
    "\"endCharacters\": \"\", \"unused\": "
  ],
  [
    "link characters",
    "\"wordSeparators\": \"-_.[]\"",
    "\"wordSeparators\": \"\""
  ],
  [
    "link characters",
    "\"identifierPieceSeparators\": \"-_\"",
    "\"identifierPieceSeparators\": \"\""
  ],
  [
    "link characters",
    "\"labelWordJoiners\": \"'’-\"",
    "\"labelWordJoiners\": \"'\\uD83D\\uDE00\""
  ],
  [
    "link names",
    "\"parameterNames\": [",
    "\"parameterNames\": [], \"unused\": ["
  ],
  [
    "link names",
    "\"authWords\": [",
    "\"authWords\": [], \"unused\": ["
  ],
  [
    "link entities",
    "\"ampersandEntities\": [\"&amp;\"",
    "\"ampersandEntities\": [], \"unused\": [\"&amp;\""
  ],
  [
    "link entities",
    "\"ampersandEntities\": [\"&amp;\"",
    "\"ampersandEntities\": [\"&\", \"&amp;\""
  ],
  [
    "link characters",
    "\"emailLocalCharacters\": ",
    "\"emailLocalCharacters\": \"\", \"unused\": "
  ],
  [
    "link schemes",
    "\"schemes\": [\"http\", \"https\"]",
    "\"schemes\": [\"http\", \"ht/tps\"]"
  ],
  [
    "detection ranges",
    "\"readThroughRanges\": [[173, 173]",
    "\"readThroughRanges\": [[32, 32], [173, 173]"
  ],
  [
    "detection ranges",
    "\"readThroughRanges\": [",
    "\"readThroughRanges\": [], \"unused\": ["
  ],
  [
    "detection ranges",
    "\"candidateEndRanges\": [",
    "\"candidateEndRanges\": [], \"unused\": ["
  ],
  [
    "detection ranges",
    "\"whitespaceRanges\": [",
    "\"whitespaceRanges\": [], \"unused\": ["
  ],
  [
    "detection ranges",
    "\"whitespaceRanges\": [[9, 13]",
    "\"whitespaceRanges\": [[9, 13], [65536, 65536]"
  ],
  [
    "link characters",
    "\"emailDomainCharacters\": \"",
    "\"emailDomainCharacters\": \"@"
  ],
  [
    "link characters",
    "\"emailLocalCharacters\": \"",
    "\"emailLocalCharacters\": \"@"
  ],
  [
    "link bracket pairs",
    "\"bracketPairs\": [\"()\", \"[]\"",
    "\"bracketPairs\": [\"\\uD83D\\uDE00\", \"[]\""
  ],
  [
    "link characters",
    "\"endCharacters\": \"",
    "\"endCharacters\": \"\\uD83D\\uDE00"
  ],
  [
    "link characters",
    "\"wordSeparators\": \"",
    "\"wordSeparators\": \"\\uD83D\\uDE00"
  ],
  [
    "link characters",
    "\"identifierCharacters\": \"",
    "\"identifierCharacters\": \"\\uD83D\\uDE00"
  ],
  [
    "link characters",
    "\"identifierPieceSeparators\": \"",
    "\"identifierPieceSeparators\": \"\\uD83D\\uDE00"
  ],
  [
    "link characters",
    "\"hexCharacters\": \"",
    "\"hexCharacters\": \"\\uD83D\\uDE00"
  ],
  [
    "link characters",
    "\"emailLocalCharacters\": \"",
    "\"emailLocalCharacters\": \"\\uD83D\\uDE00"
  ],
  [
    "link characters",
    "\"emailDomainCharacters\": \"",
    "\"emailDomainCharacters\": \"\\uD83D\\uDE00"
  ],
  [
    "detection ranges",
    "\"candidateEndRanges\": [[0, 31], [127, 159]]",
    "\"candidateEndRanges\": [[0, 31], [127, 159], [65536, 65536]]"
  ],
  [
    "detection ranges",
    "\"readThroughRanges\": [[173, 173]",
    "\"readThroughRanges\": [[1, 1], [173, 173]"
  ],
  [
    "overlap order",
    "\"overlapOrder\": [\"CARD\", \"ACCOUNT\", \"PASSWORD\", \"ID\", \"PHONE\", \"CODE\", \"ADDRESS\"]",
    "\"overlapOrder\": [\"CARD\", \"ACCOUNT\", \"PASSWORD\", \"ID\", \"PHONE\", \"CODE\"]"
  ],
  [
    "overlap order",
    "\"overlapOrder\": [\"CARD\", \"ACCOUNT\", \"PASSWORD\", \"ID\", \"PHONE\", \"CODE\", \"ADDRESS\"]",
    "\"overlapOrder\": [\"CARD\", \"ACCOUNT\", \"PASSWORD\", \"ID\", \"PHONE\", \"CODE\", \"LINK\"]"
  ],
  [
    "detection kinds",
    "\"kind\": \"ID\"",
    "\"kind\": \"CARD\""
  ],
  [
    "random lengths",
    "\"minimumPiece\": 8",
    "\"minimumPiece\": 0"
  ],
  [
    "random lengths",
    "\"paddingMaximum\": 2",
    "\"paddingMaximum\": -1"
  ],
  [
    "random characters",
    "\"padding\": \"=\"",
    "\"padding\": \"==\""
  ],
  [
    "random characters",
    "\"separators\": \"-_+/\"",
    "\"separators\": \"-_+/a\""
  ],
  [
    "random characters",
    "\"prefixJoiner\": \"_\"",
    "\"prefixJoiner\": \".\""
  ],
  [
    "random characters",
    "\"addressLocalPart\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._%+-\"",
    "\"addressLocalPart\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._%+-@\""
  ],
  [
    "random characters",
    "\"addressDomain\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-\"",
    "\"addressDomain\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-.\""
  ],
  [
    "random prefixes",
    "\"prefixes\": [\"cus\",",
    "\"prefixes\": [\"Cus\","
  ],
  [
    "random prefixes",
    "\"prefixes\": [\"cus\", \"sub\", \"pi\", \"ch\", \"pm\", \"in\", \"evt\", \"acct\", \"price\", \"prod\", \"seti\", \"si\", \"txn\", \"po\"]",
    "\"prefixes\": []"
  ],
  [
    "detection kinds",
    "\"kind\": \"ID\"",
    "\"kind\": \"BANK\""
  ],
  [
    "detection kinds",
    "\"kind\": \"ID\"",
    "\"kind\": \"LINK\""
  ],
  [
    "detection kinds",
    "\"kind\": \"ID\"",
    "\"kind\": \"TEXT\""
  ],
  [
    "detection kinds",
    "\"kind\": \"ID\"",
    "\"kind\": \"CODE\""
  ],
  [
    "detection kinds",
    "\"kind\": \"ID\"",
    "\"kind\": \"PASSWORD\""
  ],
  [
    "random lengths",
    "\"minimumRun\": 16",
    "\"minimumRun\": 0"
  ],
  [
    "random lengths",
    "\"minimumSwitches\": 2",
    "\"minimumSwitches\": 0"
  ],
  [
    "random characters",
    "\"kind\": \"ID\",\n      \"letters\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz\"",
    "\"kind\": \"ID\",\n      \"letters\": \"\""
  ],
  [
    "random characters",
    "\"digits\": \"0123456789\",\n      \"separators\": \"-_+/\"",
    "\"digits\": \"0123456789\u0660\",\n      \"separators\": \"-_+/\""
  ],
  [
    "random characters",
    "\"digits\": \"0123456789\",\n      \"separators\": \"-_+/\"",
    "\"digits\": \"0123456789a\",\n      \"separators\": \"-_+/\""
  ],
  [
    "random characters",
    "\"separators\": \"-_+/\"",
    "\"separators\": \"-_+/=\""
  ],
  [
    "random characters",
    "\"prefixJoiner\": \"_\"",
    "\"prefixJoiner\": \"__\""
  ],
  [
    "random prefixes",
    "\"prefixes\": [\"cus\",",
    "\"prefixes\": [\"cu5\","
  ],
  [
    "random prefixes",
    "\"prefixes\": [\"cus\",",
    "\"prefixes\": [\"\", \"cus\","
  ],
  [
    "detection kinds",
    "\"code\": {\n      \"kind\": \"CODE\"",
    "\"code\": {\n      \"kind\": \"OTP\""
  ],
  [
    "detection kinds",
    "\"password\": {\n      \"kind\": \"PASSWORD\"",
    "\"password\": {\n      \"kind\": \"LINK\""
  ],
  [
    "detection kinds",
    "\"password\": {\n      \"kind\": \"PASSWORD\"",
    "\"password\": {\n      \"kind\": \"CODE\""
  ],
  [
    "code and password characters",
    "\"lineBreaks\": \"\\n\\u000b\\u000c\\r\\u0085\\u2028\\u2029\"",
    "\"lineBreaks\": \"\""
  ],
  [
    "code and password characters",
    "\"splitCharacters\": \" -\\u00a0\\u202f\\u2009\"",
    "\"splitCharacters\": \" -\\u00a0\\u202f\\u2009\\uD83D\\uDE00\""
  ],
  [
    "code and password characters",
    "\"splitCharacters\": \" -\\u00a0\\u202f\\u2009\"",
    "\"splitCharacters\": \" -\\u00a0\\u202f\\u2009_\""
  ],
  [
    "code and password characters",
    "\"upperCaseLetters\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZ\"",
    "\"upperCaseLetters\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZ\\u00C4\""
  ],
  [
    "code and password characters",
    "\"currencySymbols\": \"$",
    "\"currencySymbols\": \"\", \"x\": \"$"
  ],
  [
    "code cues",
    "\"cues\": [\"code\", ",
    "\"cues\": [\"\", \"code\", "
  ],
  [
    "password labels",
    "\"labels\": [\"password\", ",
    "\"labels\": [\"\", \"password\", "
  ],
  [
    "password labels",
    "\"separatorOnlyLabels\": [\"pass\", \"PW\"]",
    "\"separatorOnlyLabels\": [\"passe\", \"PW\"]"
  ],
  [
    "password labels",
    "\"separatorWords\": [\"is\", \"was\",",
    "\"separatorWords\": [\"is\", \"\","
  ],
  [
    "code structures",
    "\"structurePrefixes\": [\"unique_id\", \"contact_id\", \"event_id\", \"calendar_id\", \"addressbook_id\", \"tabmail://\"]",
    "\"structurePrefixes\": []"
  ],
  [
    "password pairs",
    "\"quotePairs\": [\"\\\"\\\"\", ",
    "\"quotePairs\": [\"\\\"\\\"\\\"\", "
  ],
  [
    "password pairs",
    "\"bracketPairs\": [\"()\", \"（）\", \"【】\", \"[]\"]",
    "\"bracketPairs\": [\"()\", \"\\uD83D\\uDE00\", \"【】\", \"[]\"]"
  ],
  [
    "code lengths",
    "\"cueWindow\": 100",
    "\"cueWindow\": 0"
  ],
  [
    "code lengths",
    "\"digitsMinimum\": 4",
    "\"digitsMinimum\": 0"
  ],
  [
    "code lengths",
    "\"digitsMaximum\": 8",
    "\"digitsMaximum\": 3"
  ],
  [
    "code lengths",
    "\"mixedMaximum\": 8",
    "\"mixedMaximum\": 5"
  ],
  [
    "code years",
    "\"years\": [1900, 2099]",
    "\"years\": [2099, 1900]"
  ],
  [
    "password lengths",
    "\"minimumLength\": 6",
    "\"minimumLength\": 1"
  ],
  [
    "password lengths",
    "\"digitWithin\": 201",
    "\"digitWithin\": 0"
  ],
  [
    "password lengths",
    "\"lettersOnlyMinimum\": 12",
    "\"lettersOnlyMinimum\": 5"
  ],
  [
    "password lengths",
    "\"maximumLength\": 512",
    "\"maximumLength\": 11"
  ],
  [
    "code cues",
    "\"nonCues\": [\"postal code\", ",
    "\"nonCues\": [\"\", \"postal code\", "
  ],
  [
    "code lengths",
    "\"hyphenDigitsMinimum\": 3",
    "\"hyphenDigitsMinimum\": 0"
  ],
  [
    "code lengths",
    "\"hyphenDigitsMinimum\": 3",
    "\"hyphenDigitsMinimum\": 9"
  ],
  [
    "password lengths",
    "\"blankLinesBeforeValue\": 1",
    "\"blankLinesBeforeValue\": -1"
  ],
  [
    "detection kinds",
    "\"kind\": \"CARD\"",
    "\"kind\": \"CODE\""
  ],
  [
    "detection kinds",
    "\"kind\": \"CARD\"",
    "\"kind\": \"BANK\""
  ],
  [
    "detection kinds",
    "\"kind\": \"CARD\"",
    "\"kind\": \"LINK\""
  ],
  [
    "detection kinds",
    "\"kind\": \"CARD\"",
    "\"kind\": \"TEXT\""
  ],
  [
    "detection kinds",
    "\"kind\": \"CARD\"",
    "\"kind\": \"PASSWORD\""
  ],
  [
    "card characters",
    "\"separators\": \" \\t\\u00a0\\u202f\\u2009-\\u2010\\u2011\\u2012\\u2013\\u2014.|\"",
    "\"separators\": \"\""
  ],
  [
    "card characters",
    "\"separators\": \" \\t",
    "\"separators\": \"\ud83d\ude00 \\t"
  ],
  [
    "card characters",
    "\"digits\": \"0123456789\",\n      \"upperCaseLetters\"",
    "\"digits\": \"0123456789\u0660\",\n      \"upperCaseLetters\""
  ],
  [
    "card lengths",
    "\"gapMaximum\": 3",
    "\"gapMaximum\": 0"
  ],
  [
    "card lengths",
    "\"groupDigitsMinimum\": 3",
    "\"groupDigitsMinimum\": 0"
  ],
  [
    "card lengths",
    "\"groupDigitsMinimum\": 3",
    "\"groupDigitsMinimum\": 14"
  ],
  [
    "card lengths",
    "\"digitsMaximum\": 19",
    "\"digitsMaximum\": 12"
  ],
  [
    "password lengths",
    "\"blankLinesBeforeValue\": 1",
    "\"blankLinesBeforeValue\": 513"
  ],
  [
    "password labels",
    "\"separatorWords\": [\"is\", \"was\", ",
    "\"separatorWords\": [], \"unused\": [\"is\", \"was\", "
  ],
  [
    "password lengths",
    "\"digitWithin\": 201,\n      \"lettersOnlyMinimum\": 12,\n      \"maximumLength\": 512",
    "\"digitWithin\": 10,\n      \"lettersOnlyMinimum\": 12,\n      \"maximumLength\": 11"
  ],
  [
    "code and password characters",
    "\"lowerCaseLetters\": \"abcdefghijklmnopqrstuvwxyz\"",
    "\"lowerCaseLetters\": \"\""
  ],
  [
    "password value characters",
    "\"valueRanges\": [[33, 126]]",
    "\"valueRanges\": []"
  ],
  [
    "password value characters",
    "\"valueRanges\": [[33, 126]]",
    "\"valueRanges\": [[33, 65536]]"
  ],
  [
    "password value characters",
    "\"valueRanges\": [[33, 126]]",
    "\"valueRanges\": [[126, 33]]"
  ],
  [
    "code lengths",
    "\"cueWindow\": 100",
    "\"cueWindow\": 4294967296"
  ],
  [
    "password lengths",
    "\"maximumLength\": 512",
    "\"maximumLength\": 4294967296"
  ],
  [
    "password lengths",
    "\"digitWithin\": 201",
    "\"digitWithin\": 513"
  ],
  [
    "code and password characters",
    "\"upperCaseLetters\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZ\"",
    "\"upperCaseLetters\": \"\""
  ],
  [
    "code cues",
    "\"cues\": [\"code\", ",
    "\"cues\": [], \"unused\": [\"code\", "
  ],
  [
    "password labels",
    "\"labels\": [\"password\", ",
    "\"labels\": [], \"unused\": [\"password\", "
  ],
  [
    "detection kinds",
    "\"password\": {\n      \"kind\": \"PASSWORD\"",
    "\"password\": {\n      \"kind\": \"SECRET\""
  ],
  [
    "detection kinds",
    "\"code\": {\n      \"kind\": \"CODE\"",
    "\"code\": {\n      \"kind\": \"LINK\""
  ],
  [
    "password pairs",
    "\"bracketPairs\": [\"()\", \"（）\", \"【】\", \"[]\"]",
    "\"bracketPairs\": [\"()\", \"(\\uD83D\\uDE00\", \"【】\", \"[]\"]"
  ],
  [
    "code and password characters",
    "\"pieceCharacters\": \"ABC",
    "\"pieceCharacters\": \"\\uD83D\\uDE00ABC"
  ],
  [
    "code and password characters",
    "_\",\n      \"digits\": \"0123456789\"",
    "_\",\n      \"digits\": \"\""
  ],
  [
    "code and password characters",
    "\"numberSeparators\": \".,:/\"",
    "\"numberSeparators\": \"\""
  ],
  [
    "code and password characters",
    "\"separators\": \":：=—–\"",
    "\"separators\": \"\""
  ],
  [
    "code and password characters",
    "\"cellBorders\": \"|\"",
    "\"cellBorders\": \"\""
  ],
  [
    "code and password characters",
    "\"trailingPunctuation\": \".,;\"",
    "\"trailingPunctuation\": \"\""
  ],
  [
    "code lengths",
    "\"mixedMinimum\": 6",
    "\"mixedMinimum\": 0"
  ],
  [
    "code years",
    "\"years\": [1900, 2099]",
    "\"years\": [1900]"
  ],
  [
    "password pairs",
    "\"quotePairs\": [\"\\\"\\\"\", ",
    "\"quotePairs\": [], \"x\": ["
  ],
  [
    "password pairs",
    "\"bracketPairs\": [\"()\", \"（）\", \"【】\", \"[]\"]",
    "\"bracketPairs\": []"
  ],
  [
    "code structures",
    "\"structurePrefixes\": [\"unique_id\", \"contact_id\", \"event_id\", \"calendar_id\", \"addressbook_id\", \"tabmail://\"]",
    "\"structurePrefixes\": [\"unique_id\", \"\"]"
  ],
  [
    "tool call arguments",
    "\"deviceURLArguments\": {\"web_read\": [\"url\"], \"web_open\": [\"url\"]}",
    "\"deviceURLArguments\": {}"
  ],
  [
    "tool call arguments",
    "\"deviceURLArguments\": {\"web_read\": [\"url\"], \"web_open\": [\"url\"]}",
    "\"deviceURLArguments\": {\"web_read\": [], \"web_open\": [\"url\"]}"
  ],
  [
    "tool call arguments",
    "\"deviceURLArguments\": {\"web_read\": [\"url\"], \"web_open\": [\"url\"]}",
    "\"deviceURLArguments\": {\"web_read\": [\"\"], \"web_open\": [\"url\"]}"
  ],
  [
    "tool call arguments",
    "\"nameArguments\": {\"template_read\"",
    "\"nameArguments\": {\"\": [\"x\"], \"template_read\""
  ],
  [
    "tool call arguments",
    "\"modelFormArguments\": {\"template_search\": [\"query\", \"category\", \"sort\"]",
    "\"modelFormArguments\": {\"template_search\": []"
  ],
  [
    "tool call results",
    "\"privateLink\": \"This link is private to the user and cannot be opened.\"",
    "\"privateLink\": \" \""
  ],
  [
    "tool call results",
    "\"unavailable\": \"A value this call needs was not available, so it was not run.\"",
    "\"unavailable\": \"\""
  ],
  [
    "tool call results",
    "\"undecodable\": \"The arguments of this call could not be read, so it was not run.\"",
    "\"undecodable\": \"\\n\""
  ],
  [
    "tool call results",
    "\"privateName\": \"This value is private to the user and cannot be used here.\"",
    "\"privateName\": \"\""
  ],
  [
    "credential kinds",
    "\"credential\": {\n      \"kind\": \"PASSWORD\"",
    "\"credential\": {\n      \"kind\": \"CODE\""
  ],
  [
    "credential kinds",
    "\"recovery\": {\n      \"kind\": \"CODE\"",
    "\"recovery\": {\n      \"kind\": \"PASSWORD\""
  ],
  [
    "credential characters",
    "\"jsonWebToken\": {\"start\": \"eyJ\"",
    "\"jsonWebToken\": {\"start\": \"\""
  ],
  [
    "credential characters",
    "\"stops\": \"/\"",
    "\"stops\": \"\""
  ],
  [
    "credential characters",
    "\"joiner\": \"-\"",
    "\"joiner\": \"--\""
  ],
  [
    "recovery characters",
    "\"joiner\": \"-\"",
    "\"joiner\": \"a\""
  ],
  [
    "credential lengths",
    "\"wordsMaximum\": 40",
    "\"wordsMaximum\": 5"
  ],
  [
    "credential lengths",
    "\"minimum\": 35",
    "\"minimum\": 0"
  ],
  [
    "credential prefixes",
    "\"prefixes\": [\"npm_\"]",
    "\"prefixes\": []"
  ],
  [
    "credential prefixes",
    "\"keepPrefix\": false, \"body\": \"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ\", \"minimum\": 16",
    "\"keepPrefix\": false, \"body\": \"\", \"minimum\": 16"
  ],
  [
    "recovery cues",
    "\"cues\": [\"recovery code\", ",
    "\"cues\": [\"\", \"recovery code\", "
  ],
  [
    "recovery lengths",
    "\"window\": 400",
    "\"window\": 0"
  ],
  [
    "recovery lengths",
    "\"maximum\": 32",
    "\"maximum\": 5"
  ],
  [
    "credential characters",
    "\"wordCharacters\": \"ABC",
    "\"wordCharacters\": \"𐀀ABC"
  ],
  [
    "credential characters",
    "\"part\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-\"",
    "\"part\": \"\""
  ],
  [
    "credential characters",
    "\"words\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 \"",
    "\"words\": \"\""
  ],
  [
    "credential characters",
    "\"body\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=\"",
    "\"body\": \"𐀀ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=\""
  ],
  [
    "credential characters",
    "\"schemeCharacters\": \"ABC",
    "\"schemeCharacters\": \"𐀀ABC"
  ],
  [
    "credential characters",
    "\"characters\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789\",",
    "\"characters\": \"𐀀ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789\","
  ],
  [
    "credential characters",
    "\"userEnd\": \":\"",
    "\"userEnd\": \"::\""
  ],
  [
    "credential characters",
    "\"passwordEnd\": \"@\"",
    "\"passwordEnd\": \"\""
  ],
  [
    "credential characters",
    "\"begin\": \"-----BEGIN \"",
    "\"begin\": \"\""
  ],
  [
    "credential characters",
    "\"end\": \"-----END \"",
    "\"end\": \"\""
  ],
  [
    "credential characters",
    "\"label\": \"PRIVATE KEY\"",
    "\"label\": \"\""
  ],
  [
    "credential characters",
    "\"close\": \"-----\"",
    "\"close\": \"\""
  ],
  [
    "credential characters",
    "\"start\": \"://\"",
    "\"start\": \"\""
  ],
  [
    "recovery characters",
    "\"characters\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789\",",
    "\"characters\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz\","
  ],
  [
    "credential prefixes",
    "\"prefixes\": [\"hf_\"]",
    "\"prefixes\": [\"\"]"
  ],
  [
    "credential prefixes",
    "\"prefixed\": [\n        {\"prefixes\": [\"Bearer\"], \"ignoreCase\": true, \"wordEdge\": true, \"spaces\": true, \"keepPrefix\": true, \"body\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~+/=-\", \"minimum\": 16, \"exact\": false},\n        {\"prefixes\": [\"sk-\"], \"ignoreCase\": false, \"wordEdge\": true, \"spaces\": false, \"keepPrefix\": false, \"body\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-\", \"minimum\": 16, \"exact\": false},\n        {\"prefixes\": [\"sk_live_\", \"rk_live_\", \"pk_live_\"], \"ignoreCase\": false, \"wordEdge\": false, \"spaces\": false, \"keepPrefix\": false, \"body\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789\", \"minimum\": 16, \"exact\": false},\n        {\"prefixes\": [\"sk_test_\", \"rk_test_\", \"pk_test_\"], \"ignoreCase\": false, \"wordEdge\": true, \"spaces\": false, \"keepPrefix\": false, \"body\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789\", \"minimum\": 16, \"exact\": false},\n        {\"prefixes\": [\"whsec_\"], \"ignoreCase\": false, \"wordEdge\": false, \"spaces\": false, \"keepPrefix\": false, \"body\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789\", \"minimum\": 16, \"exact\": false},\n        {\"prefixes\": [\"ghp_\", \"gho_\", \"ghu_\", \"ghs_\", \"ghr_\"], \"ignoreCase\": false, \"wordEdge\": false, \"spaces\": false, \"keepPrefix\": false, \"body\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789\", \"minimum\": 16, \"exact\": false},\n        {\"prefixes\": [\"github_pat_\"], \"ignoreCase\": false, \"wordEdge\": false, \"spaces\": false, \"keepPrefix\": false, \"body\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_\", \"minimum\": 16, \"exact\": false},\n        {\"prefixes\": [\"glpat-\"], \"ignoreCase\": false, \"wordEdge\": false, \"spaces\": false, \"keepPrefix\": false, \"body\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-\", \"minimum\": 16, \"exact\": false},\n        {\"prefixes\": [\"AKIA\", \"ASIA\"], \"ignoreCase\": false, \"wordEdge\": false, \"spaces\": false, \"keepPrefix\": false, \"body\": \"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ\", \"minimum\": 16, \"exact\": true},\n        {\"prefixes\": [\"AIza\"], \"ignoreCase\": false, \"wordEdge\": false, \"spaces\": false, \"keepPrefix\": false, \"body\": \"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-\", \"minimum\": 35, \"exact\": true},\n        {\"prefixes\": [\"xoxa-\", \"xoxb-\", \"xoxe-\", \"xoxp-\", \"xoxr-\", \"xoxs-\"], \"ignoreCase\": false, \"wordEdge\": false, \"spaces\": false, \"keepPrefix\": false, \"body\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-\", \"minimum\": 16, \"exact\": false},\n        {\"prefixes\": [\"npm_\"], \"ignoreCase\": false, \"wordEdge\": false, \"spaces\": false, \"keepPrefix\": false, \"body\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789\", \"minimum\": 16, \"exact\": false},\n        {\"prefixes\": [\"hf_\"], \"ignoreCase\": false, \"wordEdge\": false, \"spaces\": false, \"keepPrefix\": false, \"body\": \"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789\", \"minimum\": 16, \"exact\": false}\n      ],",
    "\"prefixed\": [],"
  ],
  [
    "recovery cues",
    "\"cues\": [\"recovery code\", \"recovery codes\", \"backup code\", \"backup codes\", \"backup verification code\", \"backup verification codes\"]",
    "\"cues\": []"
  ],
  [
    "recovery lengths",
    "\"minimum\": 6,",
    "\"minimum\": 0,"
  ],
  [
    "credential lengths",
    "\"wordsMaximum\": 40",
    "\"wordsMaximum\": 2147483648"
  ],
  [
    "credential lengths",
    "\"minimum\": 35",
    "\"minimum\": 2147483648"
  ],
  [
    "recovery lengths",
    "\"window\": 400",
    "\"window\": 2147483648"
  ],
  [
    "recovery lengths",
    "\"maximum\": 32",
    "\"maximum\": 2147483648"
  ]
];

describe("privacy filter config", () => {
  it("loads the bundled config", () => {
    const result = decodeConfig(configText());
    expect(result.ok).toBe(true);
    expect(result.config.kinds).toEqual(["CODE", "LINK", "PASSWORD", "PHONE", "ADDRESS", "ACCOUNT", "CARD", "ID", "TEXT"]);
    expect(result.config.siteKind).toBe("LINK");
    expect(result.config.literalKind).toBe("TEXT");
    expect(Object.isFrozen(result.config.detection.link)).toBe(true);
    expect(unheldEndLookAhead(result.config)).toBe(Math.max(result.config.detection.code.cueWindow, result.config.detection.password.maximumLength,
      result.config.detection.recovery.window));
  });

  it("writes ids of 50 bits: 10 characters of 5 bits each", () => {
    const { id } = decodeConfig(configText()).config;
    expect(id.alphabet.length).toBe(32);
    expect(id.length * Math.log2(id.alphabet.length)).toBe(50);
  });

  it("holds every iOS broken-config row", () => {
    expect(BROKEN.length).toBe(231);
  });

  it.each(BROKEN)("refuses a config that breaks %s", (problem, original, broken) => {
    const text = configText();
    // Exactly once, so the edit breaks only the field the row names.
    expect(text.split(original).length).toBe(2);
    const result = decodeConfig(text.replace(original, () => broken));
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe("invalidConfig");
    expect(result.error.detail).toBe(problem);
  });

  // iOS PrivacyToolRoundTests.theHandleFormatIsChecked, row for row.
  it("checks the tool round's handle format", () => {
    const bundled = '"toolRound": {\n    "handleOpen": "\\ue000",\n    "handleClose": "\\ue001",\n    "nonceLength": 16,\n    "nonceAlphabet": "abcdefghijklmnopqrstuvwxyz0123456789"\n  }';
    const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
    const format = (open, close, length, letters) =>
      `"toolRound": {"handleOpen": ${JSON.stringify(open)}, "handleClose": ${JSON.stringify(close)}, "nonceLength": ${length}, "nonceAlphabet": ${JSON.stringify(letters)}}`;
    const text = configText();
    expect(text.split(bundled).length).toBe(2);
    expect(decodeConfig(text.replace(bundled, () => format("\uE000", "\uE001", 16, alphabet))).ok).toBe(true);
    const broken = [
      [format("a", "\uE001", 16, alphabet), "tool round delimiters"],
      [format("\uE000", "\uE000", 16, alphabet), "tool round delimiters"],
      [format("\uE000\uE000", "\uE001", 16, alphabet), "tool round delimiters"],
      [format("\uE000", "\uE001", 15, alphabet), "tool round nonce length"],
      [format("\uE000", "\uE001", 16, "aab"), "tool round nonce alphabet"],
      [format("\uE000", "\uE001", 16, "ab-"), "tool round nonce alphabet"],
      [format("\uE000", "\uE001", 16, "a"), "tool round nonce alphabet"],
      [format("\uF900", "\uE001", 16, alphabet), "tool round delimiters"],
    ];
    for (const [toolRound, problem] of broken) {
      const result = decodeConfig(text.replace(bundled, () => toolRound));
      expect(result.ok, toolRound).toBe(false);
      expect(result.error.detail, toolRound).toBe(problem);
    }
  });

  it("refuses text that is not the config's shape", () => {
    const text = configText();
    const edits = [
      // a string field given a number
      ['"excerptWithheld": "(No preview for this result. Open it to read its text.)"', '"excerptWithheld": 5'],
      // a range bound that is negative, fractional, or past 32 bits
      ['"codePointRanges": [[0, 8]', '"codePointRanges": [[-1, 8]'],
      ['"codePointRanges": [[0, 8]', '"codePointRanges": [[1.5, 8]'],
      ['"codePointRanges": [[0, 8]', '"codePointRanges": [[0, 4294967296]'],
      // a dictionary given an array
      ['"deviceURLArguments": {"web_read": ["url"], "web_open": ["url"]}', '"deviceURLArguments": [["url"]]'],
      // a boolean field given a string
      ['"spaces": true', '"spaces": "true"'],
    ];
    const edited = edits.map(([original, replacement]) => {
      expect(text.split(original).length, original).toBe(2);
      return text.replace(original, () => replacement);
    });
    for (const candidate of ["{}", "not json", "[]", text.replace('"version": 1', '"version": "1"'), text.replace('"version": 1', '"version": 1.5'), ...edited]) {
      const result = decodeConfig(candidate);
      expect(result.ok).toBe(false);
      expect(result.error.detail).toBe("undecodable");
    }
  });

  it("freezes arrays as well as objects", () => {
    const { config } = decodeConfig(configText());
    expect(Object.isFrozen(config.kinds)).toBe(true);
    expect(Object.isFrozen(config.detection.readThroughRanges)).toBe(true);
    expect(Object.isFrozen(config.detection.readThroughRanges[0])).toBe(true);
  });
});
