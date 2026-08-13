import { describe, it, expect } from 'vitest';
import { parseSitemap, dedupeAndCap, extractBodyText, resolveFeedHref, MAX_SNAPSHOT_TEXT } from '../src/crawl';

const ORIGIN = 'https://example.com';

describe('parseSitemap', () => {
  it('parses a <urlset> into entries (same-origin only)', () => {
    const xml = `<?xml version="1.0"?><urlset>
      <url><loc>https://example.com/a</loc><lastmod>2026-01-01</lastmod></url>
      <url><loc>https://example.com/b</loc></url>
      <url><loc>https://other.com/c</loc></url>
    </urlset>`;
    const { entries, sitemaps } = parseSitemap(xml, ORIGIN);
    expect(entries).toEqual([
      { loc: 'https://example.com/a', lastmod: '2026-01-01' },
      { loc: 'https://example.com/b', lastmod: null },
    ]);
    expect(sitemaps).toEqual([]);
  });

  it('parses a <sitemapindex> into child sitemap locations', () => {
    const xml = `<?xml version="1.0"?><sitemapindex>
      <sitemap><loc>https://example.com/sitemap-1.xml</loc></sitemap>
      <sitemap><loc>https://example.com/sitemap-2.xml</loc></sitemap>
      <sitemap><loc>https://cdn.other.com/s.xml</loc></sitemap>
    </sitemapindex>`;
    const { entries, sitemaps } = parseSitemap(xml, ORIGIN);
    expect(entries).toEqual([]);
    expect(sitemaps).toEqual(['https://example.com/sitemap-1.xml', 'https://example.com/sitemap-2.xml']);
  });

  it('rejects prefix-lookalike origins: userinfo tricks, lookalike hosts, unparseable locs', () => {
    const xml = `<?xml version="1.0"?><urlset>
      <url><loc>https://example.com@evil.net/steal</loc></url>
      <url><loc>https://example.com.evil.net/steal</loc></url>
      <url><loc>https://example.com:8443/other-port</loc></url>
      <url><loc>not a url at all</loc></url>
      <url><loc>https://example.com/legit</loc></url>
    </urlset>`;
    const { entries } = parseSitemap(xml, ORIGIN);
    expect(entries.map((e) => e.loc)).toEqual(['https://example.com/legit']);
  });

  it('rejects lookalike child sitemaps in a <sitemapindex>', () => {
    const xml = `<sitemapindex>
      <sitemap><loc>https://example.com@evil.net/s.xml</loc></sitemap>
      <sitemap><loc>https://example.com/s.xml</loc></sitemap>
    </sitemapindex>`;
    expect(parseSitemap(xml, ORIGIN).sitemaps).toEqual(['https://example.com/s.xml']);
  });
});

describe('dedupeAndCap', () => {
  it('dedupes by loc, keeping first occurrence', () => {
    const { entries, truncated } = dedupeAndCap(
      [
        { loc: 'https://example.com/a', lastmod: '1' },
        { loc: 'https://example.com/a', lastmod: '2' },
        { loc: 'https://example.com/b', lastmod: null },
      ],
      2000
    );
    expect(entries.map((e) => e.loc)).toEqual(['https://example.com/a', 'https://example.com/b']);
    expect(entries[0].lastmod).toBe('1');
    expect(truncated).toBe(false);
  });

  it('caps the total and flags truncation', () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ loc: `https://example.com/${i}`, lastmod: null }));
    const { entries, truncated } = dedupeAndCap(many, 3);
    expect(entries).toHaveLength(3);
    expect(truncated).toBe(true);
  });
});

// --- body-text capture -------------------------------------------------------
// The snapshot's `text` is what an AI crawler reads: a plain fetch, no JS. These
// tests are the proof that code never leaks into it — an HTMLRewriter `text`
// handler on `body` DOES receive <script>/<style>/<noscript>/<template>/<svg>
// content (measured on workerd), and `el.remove()` does not suppress it, which
// is why extraction is a pure pass over the buffered HTML instead.
describe('extractBodyText', () => {
  it('captures readable copy and counts its words', () => {
    const html = `<html><head><title>T</title><meta name="description" content="D"></head>
      <body><h1>Caching explained</h1><p>Edge caches store <strong>copies</strong> near users.</p></body></html>`;
    expect(extractBodyText(html)).toEqual({
      text: 'Caching explained Edge caches store copies near users.',
      wordCount: 8,
    });
  });

  it('excludes script, style, noscript, template, svg and iframe content', () => {
    const html = `<html><head><style>.a{color:red}</style></head><body>
      <h1>Real</h1>
      <script>var LEAK_JS = 1; console.log("LEAK_STRING");</script>
      <script type="application/ld+json">{"@type":"LEAK_JSONLD"}</script>
      <style>.b{content:"LEAK_CSS"}</style>
      <noscript>LEAK_NOSCRIPT</noscript>
      <template><p>LEAK_TEMPLATE</p></template>
      <svg viewBox="0 0 1 1"><title>LEAK_SVG_TITLE</title><text>LEAK_SVG_TEXT</text></svg>
      <iframe src="/x"><p>LEAK_IFRAME</p></iframe>
      <p>Copy</p></body></html>`;
    const { text } = extractBodyText(html);
    expect(text).toBe('Real Copy');
    expect(text).not.toMatch(/LEAK/);
  });

  it('gives an unclosed script the rest of the document (as the parser does)', () => {
    const html = '<body><p>Before</p><script>var a = 1; <p>After</p>';
    expect(extractBodyText(html)).toEqual({ text: 'Before', wordCount: 1 });
  });

  it('ends a script at the first </script>, even inside a JS string', () => {
    const html = `<body><p>A</p><script>var s = "</script>";</script><p>B</p></body>`;
    // Everything after the first close tag is markup again — including the
    // stray `";` the browser also renders. What matters: no JS identifiers leak.
    const { text } = extractBodyText(html);
    expect(text).toContain('A');
    expect(text).toContain('B');
    expect(text).not.toContain('var s');
  });

  it('drops head metadata and HTML comments but keeps stray copy before <body>', () => {
    const html = `<!doctype html><html><head><title>Title</title></head>Stray<!-- HIDDEN --><body><p>Copy</p></body></html>`;
    expect(extractBodyText(html).text).toBe('Stray Copy');
  });

  it('puts a word boundary at every tag, so adjacent blocks never fuse', () => {
    expect(extractBodyText('<body><p>Hello</p><p>World</p></body>').wordCount).toBe(2);
  });

  it('decodes entities and collapses whitespace, including &nbsp;', () => {
    const html = '<body><p>Tom&nbsp;&amp;\n\n  Jerry &lt;tag&gt; &#8212; &#x2014;</p></body>';
    // 3 words: `&` and the two em dashes are punctuation, not words.
    expect(extractBodyText(html)).toEqual({ text: 'Tom & Jerry <tag> — —', wordCount: 3 });
  });

  it('does not double-decode an already-escaped entity', () => {
    expect(extractBodyText('<body>&amp;lt;p&amp;gt;</body>').text).toBe('&lt;p&gt;');
  });

  it('does not let a SELF-closing <svg/> swallow the rest of the page', () => {
    expect(extractBodyText('<body><p>A</p><svg viewBox="0 0 1 1"/><p>B</p></body>').text).toBe('A B');
  });

  it('keeps a tag whole when a quoted attribute contains ">"', () => {
    expect(extractBodyText('<body><a title="a > b" href="/x">Link</a> here</body>').text).toBe('Link here');
  });

  it('leaves comparison signs in prose alone', () => {
    expect(extractBodyText('<body><p>5 < 10 and 20 > 3</p></body>').text).toBe('5 < 10 and 20 > 3');
  });

  it('still strips a tag with an unbalanced quote', () => {
    expect(extractBodyText('<body><a href="/x>Link</a> here</body>').text).toBe('Link here');
  });

  it('tolerates an unterminated final tag', () => {
    expect(extractBodyText('<body><p>Copy</p><div class="x').text).toBe('Copy');
  });

  it('reads a JS shell as no text at all', () => {
    const html = `<html><head><title>App</title></head><body><div id="root"></div>
      <script src="/app.js"></script><script>window.__DATA__={"a":1};</script></body></html>`;
    expect(extractBodyText(html)).toEqual({ text: null, wordCount: 0 });
  });

  // A commented-out or quoted open tag is NOT an element. Reading one as an
  // unclosed raw-text element deletes the rest of the page and records a real
  // page as a JS shell — the exact false signal this snapshot exists to catch.
  it('keeps copy after a commented-out <script> open tag', () => {
    const html = '<body><!-- <script> --><p>REAL COPY</p></body>';
    expect(extractBodyText(html)).toEqual({ text: 'REAL COPY', wordCount: 2 });
  });

  it('keeps copy after a commented-out <noscript> open tag', () => {
    const html = '<body><!-- <noscript> --><p>REAL COPY</p></body>';
    expect(extractBodyText(html)).toEqual({ text: 'REAL COPY', wordCount: 2 });
  });

  it('keeps copy after an open tag written inside an attribute value', () => {
    expect(extractBodyText('<p data-x="<script>">REAL COPY</p>').text).toBe('REAL COPY');
  });

  it('does not let a nested <svg> or <template> end its parent early', () => {
    expect(extractBodyText('<body><svg><svg></svg>LEAK</svg><p>Copy</p></body>').text).toBe('Copy');
    expect(extractBodyText('<body><template><template></template>LEAK</template><p>Copy</p></body>').text).toBe('Copy');
  });

  // Same answer as the cloud's shared/md-extract extractPage: with no </head>
  // and no <body> there is no boundary to trust, so the document is read whole.
  it('reads a head-only document whole when neither </head> nor <body> exists', () => {
    expect(extractBodyText('<html><head><title>TitleWord</title><p>Copy</p>').text).toBe('TitleWord Copy');
  });

  it('caps stored text at a word boundary but counts the whole page', () => {
    const words = 2000; // "word " * 2000 = 10000 chars, well past the cap
    const html = `<body><p>${Array.from({ length: words }, () => 'word').join(' ')}</p></body>`;
    const { text, wordCount } = extractBodyText(html);
    expect(wordCount).toBe(words); // honest: counted BEFORE the cap
    expect(text!.length).toBeLessThanOrEqual(MAX_SNAPSHOT_TEXT);
    expect(text!.length).toBeGreaterThan(MAX_SNAPSHOT_TEXT - 10);
    expect(text!.endsWith('word')).toBe(true); // never cut mid-word
    expect(text).not.toMatch(/\s$/);
  });
});

// ---------------------------------------------------------------------------
// resolveFeedHref — the advertised feed. This is the decision behind the
// `link[rel="alternate"]` handler, extracted so it can be tested without a
// workerd HTMLRewriter (same shape as articleMeta).
// ---------------------------------------------------------------------------

describe('resolveFeedHref', () => {
  const PAGE = 'https://example.com/blog/post';

  it('resolves a same-origin feed to a PATH', () => {
    expect(resolveFeedHref('application/atom+xml', '/feed.xml', PAGE)).toBe('/feed.xml');
  });

  it('resolves a RELATIVE href against the page it was found on', () => {
    expect(resolveFeedHref('application/rss+xml', 'rss.xml', PAGE)).toBe('/blog/rss.xml');
    expect(resolveFeedHref('application/rss+xml', '../rss.xml', PAGE)).toBe('/rss.xml');
  });

  it('resolves a protocol-relative and an absolute same-origin href to a path too', () => {
    expect(resolveFeedHref('application/atom+xml', '//example.com/feed.xml', PAGE)).toBe('/feed.xml');
    expect(resolveFeedHref('application/atom+xml', 'https://example.com/feed.xml', PAGE)).toBe('/feed.xml');
  });

  it('keeps a CROSS-ORIGIN feed absolute — it is a real feed, but not this site’s file', () => {
    expect(resolveFeedHref('application/rss+xml', 'https://feeds.feedburner.com/example', PAGE)).toBe(
      'https://feeds.feedburner.com/example'
    );
    // A different scheme or port is a different origin, and the URL must survive whole.
    expect(resolveFeedHref('application/rss+xml', 'http://example.com/feed.xml', PAGE)).toBe('http://example.com/feed.xml');
  });

  it('accepts every feed media type, and only those', () => {
    for (const t of ['application/atom+xml', 'application/rss+xml', 'application/rdf+xml', 'application/feed+json']) {
      expect(resolveFeedHref(t, '/f', PAGE)).toBe('/f');
    }
    for (const t of ['text/html', 'application/xml', 'text/xml', 'application/json', 'text/markdown', 'image/x-icon']) {
      expect(resolveFeedHref(t, '/f', PAGE)).toBeNull();
    }
  });

  it('ignores case and media-type parameters, as a Content-Type does', () => {
    expect(resolveFeedHref('Application/Atom+XML', '/feed.xml', PAGE)).toBe('/feed.xml');
    expect(resolveFeedHref('application/rss+xml; charset=utf-8', '/feed.xml', PAGE)).toBe('/feed.xml');
    expect(resolveFeedHref('  application/atom+xml  ', '/feed.xml', PAGE)).toBe('/feed.xml');
  });

  it('is NULL for an hreflang alternate — the most common alternate link on the web', () => {
    // <link rel="alternate" hreflang="fr" href="/fr/blog/post"> carries no type.
    expect(resolveFeedHref(null, '/fr/blog/post', PAGE)).toBeNull();
    expect(resolveFeedHref('', '/fr/blog/post', PAGE)).toBeNull();
    // Nor does an mdtwin / text alternate become a feed.
    expect(resolveFeedHref('text/markdown', '/blog/post.md', PAGE)).toBeNull();
  });

  it('is NULL for a missing, blank or unusable href', () => {
    expect(resolveFeedHref('application/atom+xml', null, PAGE)).toBeNull();
    expect(resolveFeedHref('application/atom+xml', '   ', PAGE)).toBeNull();
    // Almost any junk resolves against a base — that is what a base is for —
    // so the parse guard earns its keep on an invalid AUTHORITY, not on junk.
    expect(resolveFeedHref('application/atom+xml', 'https://[not-ipv6/feed', PAGE)).toBeNull();
  });

  it('refuses a non-http(s) scheme — javascript: and data: advertise no feed', () => {
    expect(resolveFeedHref('application/atom+xml', 'javascript:alert(1)', PAGE)).toBeNull();
    expect(resolveFeedHref('application/feed+json', 'data:application/json,{}', PAGE)).toBeNull();
    expect(resolveFeedHref('application/atom+xml', 'mailto:me@example.com', PAGE)).toBeNull();
  });

  it('decodes HTML entities before resolving, so a query survives intact', () => {
    // The attribute as WRITTEN in the markup; without decoding, the query would
    // carry a literal "amp;format" parameter.
    expect(resolveFeedHref('application/rss+xml', '/feed?type=atom&amp;v=2', PAGE)).toBe('/feed?type=atom&v=2');
  });

  it('drops a fragment, which cannot address a feed document', () => {
    expect(resolveFeedHref('application/atom+xml', '/feed.xml#recent', PAGE)).toBe('/feed.xml');
  });
});
