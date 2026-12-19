/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// webRead.test.js — Tests for chat/tools/web_read.js
//
// Tests URL validation, that robots.txt is not asked, content extraction, and run().

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { decodeConfig } from '../agent/modules/privacyFilter/config.js';
import { PrivacyToolRound } from '../agent/modules/privacyFilter/toolRound.js';

const config = decodeConfig(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)),
  '../agent/modules/privacyFilter/privacy-filter-config.json'), 'utf8')).config;
const { webReadMaximumBytes, webReadMaximumUnits, notes } = config.toolSources;

// ---------------------------------------------------------------------------
// globalThis mocks
// ---------------------------------------------------------------------------
globalThis.browser = {
  tmWebFetch: {
    fetch: vi.fn(async (url, options) => {
      return {
        status: 200,
        statusText: 'OK',
        responseText: '<html><body>Hello World</body></html>',
        contentType: 'text/html',
      };
    }),
  },
};

// DOMParser mock for extractTextFromHTML
class MockDocument {
  constructor() {
    this.body = { textContent: '' };
    this._elements = [];
  }
  querySelectorAll() { return { forEach: () => {} }; }
}

globalThis.DOMParser = class {
  parseFromString(html) {
    const doc = new MockDocument();
    // Simple text extraction
    const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    doc.body.textContent = text;
    return doc;
  }
};

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------
vi.mock('../agent/modules/utils.js', () => ({
  log: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Import after mocks
// ---------------------------------------------------------------------------
import { run as runTool } from '../chat/tools/web_read.js';

// The tool run on a round's recorder. A text result is given back with its handle replaced by the text it recorded,
// as the model would read it before the filter's cut; `recorded` holds the round's pieces.
let recorded = [];
async function run(args) {
  const round = new PrivacyToolRound(config);
  const result = await runTool(args, { privacyRound: { recorder: round } });
  if (typeof result !== 'string') {
    recorded = [];
    return result;
  }
  const [part] = round.parts([result]);
  recorded = (part.pieces ?? []).filter((piece) => typeof piece.cut === 'string');
  return part.pieces ? part.pieces.map((piece) => piece.text ?? piece.cut).join('') : part.text;
}

describe('web_read', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset default fetch mock
    browser.tmWebFetch.fetch.mockImplementation(async (url) => {
      return {
        status: 200,
        statusText: 'OK',
        responseText: '<html><body><p>Hello World</p></body></html>',
        contentType: 'text/html',
      };
    });
  });

  // --- URL validation ---
  describe('URL validation', () => {
    it('should return error for missing url', async () => {
      const result = await run({});
      expect(result).toEqual(expect.objectContaining({ error: expect.stringContaining('url') }));
    });

    it('should return error for null url', async () => {
      const result = await run({ url: null });
      expect(result).toEqual(expect.objectContaining({ error: expect.stringContaining('url') }));
    });

    it('should return error for non-string url', async () => {
      const result = await run({ url: 42 });
      expect(result).toEqual(expect.objectContaining({ error: expect.stringContaining('url') }));
    });

    it('should return error for invalid URL format', async () => {
      const result = await run({ url: 'not-a-url' });
      expect(result).toEqual(expect.objectContaining({ error: expect.stringContaining('Invalid URL') }));
    });

    it('should return error for non-http protocol', async () => {
      const result = await run({ url: 'ftp://example.com' });
      expect(result).toEqual(expect.objectContaining({ error: expect.stringContaining('http') }));
    });

    it('should accept http:// URLs', async () => {
      const result = await run({ url: 'http://example.com/page' });
      expect(typeof result).toBe('string');
      expect(result).toContain('URL: http://example.com/page');
    });

    it('should accept https:// URLs', async () => {
      const result = await run({ url: 'https://example.com/page' });
      expect(typeof result).toBe('string');
    });
  });

  // --- robots.txt ---
  // A page is read because the user asked for it, as a browser opens one: robots.txt is not asked.
  describe('robots.txt', () => {
    it('reads the page alone, without asking robots.txt', async () => {
      const result = await run({ url: 'https://example.com/secret/page' });
      expect(typeof result).toBe('string');
      expect(browser.tmWebFetch.fetch).toHaveBeenCalledTimes(1);
      expect(browser.tmWebFetch.fetch).toHaveBeenCalledWith('https://example.com/secret/page', expect.anything());
    });

    it('reads a page a robots.txt would disallow', async () => {
      browser.tmWebFetch.fetch.mockImplementation(async (url) => {
        if (url.endsWith('/robots.txt')) {
          return { status: 200, statusText: 'OK', responseText: 'User-agent: *\nDisallow: /', contentType: 'text/plain' };
        }
        return { status: 200, statusText: 'OK', responseText: 'Secret content', contentType: 'text/plain' };
      });
      const result = await run({ url: 'https://example.com/secret/page' });
      expect(result).toContain('Secret content');
    });
  });

  // --- HTTP errors ---
  describe('HTTP error handling', () => {
    it('should return error for HTTP 500', async () => {
      browser.tmWebFetch.fetch.mockImplementation(async (url) => {
        return { status: 500, statusText: 'Internal Server Error', responseText: '', contentType: 'text/html' };
      });
      const result = await run({ url: 'https://example.com/error' });
      expect(result).toEqual(expect.objectContaining({ error: expect.stringContaining('500') }));
    });

    it('should return error for fetch failure', async () => {
      browser.tmWebFetch.fetch.mockImplementation(async (url) => {
        throw new Error('Network error');
      });
      const result = await run({ url: 'https://example.com/fail' });
      expect(result).toEqual(expect.objectContaining({ error: expect.stringContaining('fetch') }));
    });

    it('should return error for network error response', async () => {
      browser.tmWebFetch.fetch.mockImplementation(async (url) => {
        return { error: true, errorMessage: 'DNS resolution failed' };
      });
      const result = await run({ url: 'https://example.com/fail' });
      expect(result).toEqual(expect.objectContaining({ error: expect.stringContaining('DNS') }));
    });
  });

  // --- Content extraction ---
  describe('content handling', () => {
    it('should include URL and content type in output', async () => {
      const result = await run({ url: 'https://example.com/page' });
      expect(result).toContain('URL: https://example.com/page');
      expect(result).toContain('Content-Type:');
    });

    it('should return plain text for non-HTML content', async () => {
      browser.tmWebFetch.fetch.mockImplementation(async (url) => {
        return { status: 200, statusText: 'OK', responseText: 'Just plain text', contentType: 'text/plain' };
      });
      const result = await run({ url: 'https://example.com/text' });
      expect(result).toContain('Just plain text');
    });

    it('should extract text from HTML content', async () => {
      const result = await run({ url: 'https://example.com/page' });
      expect(result).toContain('Hello World');
    });

    it('records the page text as a cut at the text limit, with a held end, and writes no length line', async () => {
      browser.tmWebFetch.fetch.mockImplementation(async () => ({ status: 200, statusText: 'OK', responseText: 'Just plain text', contentType: 'text/plain' }));
      const result = await run({ url: 'https://example.com/text' });
      expect(recorded).toEqual([{ cut: 'Just plain text', limit: webReadMaximumUnits, keepingEnd: false, unheldEnd: false }]);
      expect(result).not.toContain('Content-Length');
      expect(result).not.toContain(notes.webPageCut);
      expect(result.endsWith('Content:\nJust plain text')).toBe(true);
    });

    it('reads a page up to the raw cap, marks the cut end unheld, and says the page was cut', async () => {
      const page = 'x'.repeat(webReadMaximumBytes) + 'TAIL';
      browser.tmWebFetch.fetch.mockImplementation(async () => ({ status: 200, statusText: 'OK', responseText: page, contentType: 'text/plain' }));
      const result = await run({ url: 'https://example.com/big' });
      expect(recorded).toEqual([{ cut: 'x'.repeat(webReadMaximumBytes), limit: webReadMaximumUnits, keepingEnd: false, unheldEnd: true }]);
      expect(result).toContain(notes.webPageCut);
      expect(result).not.toContain('TAIL');
    });

    it('holds a page exactly the raw cap long whole, its end held, and says only that the text was cut', async () => {
      const page = 'y'.repeat(webReadMaximumBytes);
      browser.tmWebFetch.fetch.mockImplementation(async () => ({ status: 200, statusText: 'OK', responseText: page, contentType: 'text/plain' }));
      const result = await run({ url: 'https://example.com/exact' });
      expect(recorded[0].unheldEnd).toBe(false);
      expect(recorded[0].cut).toBe(page);
      expect(result).toContain(notes.webPageCut);
    });

    it('says the page was cut when its text alone passes the text limit, the read held whole', async () => {
      const page = 'z'.repeat(webReadMaximumUnits + 1);
      browser.tmWebFetch.fetch.mockImplementation(async () => ({ status: 200, statusText: 'OK', responseText: page, contentType: 'text/plain' }));
      const result = await run({ url: 'https://example.com/long' });
      expect(recorded[0].unheldEnd).toBe(false);
      expect(result).toContain(notes.webPageCut);
    });

    it('does not say the page was cut when its text is exactly the text limit', async () => {
      const page = 'w'.repeat(webReadMaximumUnits);
      browser.tmWebFetch.fetch.mockImplementation(async () => ({ status: 200, statusText: 'OK', responseText: page, contentType: 'text/plain' }));
      expect(await run({ url: 'https://example.com/fits' })).not.toContain(notes.webPageCut);
    });
  });

  // A page's text is never written raw: with no recorder the call throws before it fetches anything.
  it('throws with no recorder, fetching nothing', async () => {
    await expect(runTool({ url: 'https://example.com/page' }, {})).rejects.toMatchObject({ code: 'noRecorder' });
    expect(browser.tmWebFetch.fetch).not.toHaveBeenCalled();
  });

  // A URL's path and query can carry what the user asked about: every log line names the host only.
  describe('logs', () => {
    const logged = async () => (await import('../agent/modules/utils.js')).log.mock.calls.map(([message]) => String(message));

    it('name the host of a page it reads, never its path or query', async () => {
      const result = await run({ url: 'https://example.com/quillfeather/notes?q=quillfeather' });
      expect(typeof result).toBe('string');
      expect(browser.tmWebFetch.fetch).toHaveBeenCalledWith('https://example.com/quillfeather/notes?q=quillfeather', expect.anything());
      const lines = await logged();
      expect(lines.some((message) => message.includes('host example.com'))).toBe(true);
      expect(lines.filter((message) => message.includes('quillfeather'))).toEqual([]);
    });

    // Thunderbird's URL parser quotes the input in its error ("<input> is not a valid URL."), Node's does not, so the
    // parser stands in with Thunderbird's message.
    it('leave out the address a URL parser refused', async () => {
      const NodeURL = globalThis.URL;
      globalThis.URL = class extends NodeURL {
        constructor(input, base) {
          if (String(input).includes('quillfeather')) throw new TypeError(`${input} is not a valid URL.`);
          super(input, base);
        }
      };
      try {
        expect(await run({ url: 'example.com/quillfeather?q=quillfeather' })).toEqual({ error: 'Invalid URL format' });
      } finally {
        globalThis.URL = NodeURL;
      }
      expect(browser.tmWebFetch.fetch).not.toHaveBeenCalled();
      const lines = await logged();
      expect(lines.some((message) => message.includes('invalid URL format'))).toBe(true);
      expect(lines.filter((message) => message.includes('quillfeather'))).toEqual([]);
    });
  });
});
