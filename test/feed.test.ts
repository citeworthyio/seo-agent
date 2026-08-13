import { describe, it, expect } from 'vitest';
import {
  buildAtomFeed,
  generateFeed,
  createFeedProposal,
  feedProposalBlockedReason,
  FEED_MAX_ENTRIES,
  type FeedPage,
  type FeedConfig,
} from '../src/feed';
import { createProposal, decideProposal, revertById, ApiError } from '../src/actions';
import { resourceKey, RESOURCE_FIELDS, fixedResourceSpec } from '../src/overrides';
import { BYPASS_HEADER } from '../src/robotstxt';

const config: FeedConfig = { siteUrl: 'https://example.com', siteName: 'Example', articlePathPrefix: '/blog/' };

const page = (p: Partial<FeedPage> & { path: string }): FeedPage => ({
  status: 200,
  noindex: 0,
  title: 'A title',
  description: null,
  error: null,
  jsonldTypes: null,
  datePublished: null,
  dateModified: null,
  author: null,
  lastmod: null,
  ...p,
});

/** An article by prefix with a published date — the ordinary case. */
const article = (p: Partial<FeedPage> & { path: string }): FeedPage =>
  page({ datePublished: '2026-08-01T00:00:00.000Z', ...p });

const ids = (xml: string): string[] => [...xml.matchAll(/ {4}<id>([^<]*)<\/id>/g)].map((m) => m[1]);
const updates = (xml: string): string[] => [...xml.matchAll(/ {4}<updated>([^<]*)<\/updated>/g)].map((m) => m[1]);
const feedUpdated = (xml: string): string | null => /^ {2}<updated>([^<]*)<\/updated>$/m.exec(xml)?.[1] ?? null;

// ---------------------------------------------------------------------------
// buildAtomFeed — pure.
// ---------------------------------------------------------------------------

describe('buildAtomFeed — the document', () => {
  it('emits a well-formed Atom 1.0 feed with the required feed-level elements', () => {
    const out = buildAtomFeed([article({ path: '/blog/a' })], config);
    expect(out.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
    expect(out).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
    expect(out).toContain('  <id>https://example.com</id>');
    expect(out).toContain('  <title>Example</title>');
    expect(out).toContain('<link rel="self" href="https://example.com/feed.xml"/>');
    expect(out).toContain('<link rel="alternate" href="https://example.com/"/>');
    expect(out.trimEnd().endsWith('</feed>')).toBe(true);
    // Every tag opened is closed: a crude well-formedness check that still
    // catches the failure that matters (an unescaped title breaking the doc).
    expect(out.match(/<entry>/g)).toHaveLength(1);
    expect(out.match(/<\/entry>/g)).toHaveLength(1);
  });

  it('gives an entry an id, a title, an alternate link and an updated', () => {
    const out = buildAtomFeed([article({ path: '/blog/a', title: 'Hello' })], config);
    expect(out).toContain('    <id>https://example.com/blog/a</id>');
    expect(out).toContain('    <title>Hello</title>');
    expect(out).toContain('    <link rel="alternate" href="https://example.com/blog/a"/>');
    expect(updates(out)).toEqual(['2026-08-01T00:00:00.000Z']);
  });

  it("titles an untitled page with its own path rather than nothing", () => {
    const out = buildAtomFeed([article({ path: '/blog/a', title: null })], config);
    expect(out).toContain('    <title>/blog/a</title>');
  });

  it('normalizes a trailing slash on SITE_URL', () => {
    const out = buildAtomFeed([article({ path: '/blog/a' })], { ...config, siteUrl: 'https://example.com///' });
    expect(ids(out)).toEqual(['https://example.com/blog/a']);
    expect(out).toContain('<id>https://example.com</id>');
    expect(out).toContain('href="https://example.com/feed.xml"');
  });

  it('falls back to the site URL as a title when no site name is configured', () => {
    const out = buildAtomFeed([article({ path: '/blog/a' })], { ...config, siteName: '' });
    expect(out).toContain('  <title>https://example.com</title>');
  });

  it('emits <summary> and <author> only when the page had them', () => {
    const withBoth = buildAtomFeed([article({ path: '/blog/a', description: 'A post', author: 'Ada' })], config);
    expect(withBoth).toContain('    <summary>A post</summary>');
    expect(withBoth).toContain('    <author><name>Ada</name></author>');
    const without = buildAtomFeed([article({ path: '/blog/b' })], config);
    expect(without).not.toContain('<summary>');
    expect(without).not.toContain('    <author>'); // no entry byline...
    expect(without).toContain('  <author><name>Example</name></author>'); // ...but the FEED still has one
  });

  // RFC 4287 wants an author somewhere: the feed's, when an entry has none.
  it('names the site as the feed-level author, and never as an entry byline', () => {
    const out = buildAtomFeed([article({ path: '/blog/a' })], config);
    expect(out.match(/<author>/g)).toHaveLength(1);
    expect(out.indexOf('<author>')).toBeLessThan(out.indexOf('<entry>'));
  });

  // A clipped emoji must not take the whole document down with it.
  it('never emits a lone surrogate from a title clipped mid-emoji', () => {
    const out = buildAtomFeed([article({ path: '/blog/a', title: `${'x'.repeat(199)}😀 tail` })], config);
    expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    expect(out).toContain(`<title>${'x'.repeat(199)}</title>`);
  });

  it('is byte-stable for a stable crawl — a re-run produces no new diff', () => {
    const pages = [article({ path: '/blog/a' }), article({ path: '/blog/b', datePublished: '2026-07-01T00:00:00.000Z' })];
    expect(buildAtomFeed(pages, config)).toBe(buildAtomFeed([...pages], config));
  });

  it('an empty item set yields a feed with no entries and no invented <updated>', () => {
    const out = buildAtomFeed([], config);
    expect(out).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
    expect(out).not.toContain('<entry>');
    expect(feedUpdated(out)).toBeNull();
    expect(out.trimEnd().endsWith('</feed>')).toBe(true);
  });
});

describe('buildAtomFeed — escaping', () => {
  it('XML-escapes titles, summaries, authors and URLs', () => {
    const out = buildAtomFeed(
      [
        article({
          path: '/blog/a?x=1&y=2',
          title: 'Fish <b>&</b> "chips"',
          description: "it's <script>alert(1)</script>",
          author: 'A & B',
        }),
      ],
      config,
    );
    expect(out).toContain('<title>Fish &lt;b&gt;&amp;&lt;/b&gt; &quot;chips&quot;</title>');
    expect(out).toContain('<id>https://example.com/blog/a?x=1&amp;y=2</id>');
    expect(out).toContain('<author><name>A &amp; B</name></author>');
    expect(out).not.toContain('<script>');
    // Nothing anywhere is a bare or unknown entity.
    expect(out).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/);
  });

  // Snapshots store the page's raw bytes, entities and all. Escaping without
  // decoding first turns "Ben &amp; Jerry" into "Ben &amp;amp; Jerry" — a
  // literal "&amp;" visible in every reader.
  it('decodes stored entities exactly once before escaping', () => {
    const out = buildAtomFeed(
      [article({ path: '/blog/a', title: 'Ben &amp; Jerry', description: 'Ben &amp; Jerry&#39;s', author: 'Ben &amp; Jerry' })],
      config,
    );
    expect(out).toContain('<title>Ben &amp; Jerry</title>');
    expect(out).toContain('<summary>Ben &amp; Jerry&apos;s</summary>');
    expect(out).toContain('<author><name>Ben &amp; Jerry</name></author>');
    expect(out).not.toContain('&amp;amp;');
  });

  it('flattens a title that carries newlines or control characters', () => {
    const out = buildAtomFeed([article({ path: '/blog/a', title: 'two\nlines\u0007here' })], config);
    expect(out).toContain('<title>two lines here</title>');
    expect(updates(out)).toHaveLength(1);
  });

  it('drops paths that could not have come from a URL pathname', () => {
    const out = buildAtomFeed(
      [
        article({ path: 'blog/a' }),
        article({ path: '/blog/a b' }),
        article({ path: '/blog/a\\b' }),
        article({ path: '/blog/a\nb' }),
        article({ path: '/blog/../etc' }),
        article({ path: '//evil.com/x' }),
        article({ path: '/blog/fine' }),
      ],
      config,
    );
    expect(ids(out)).toEqual(['https://example.com/blog/fine']);
  });
});

describe('buildAtomFeed — item selection', () => {
  it('excludes non-200, errored and noindexed pages', () => {
    const out = buildAtomFeed(
      [
        article({ path: '/blog/ok' }),
        article({ path: '/blog/404', status: 404 }),
        article({ path: '/blog/301', status: 301 }),
        article({ path: '/blog/boom', status: 0, error: 'timeout' }),
        article({ path: '/blog/hidden', noindex: 1 }),
        article({ path: '/blog/hidden-bool', noindex: true }),
      ],
      config,
    );
    expect(ids(out)).toEqual(['https://example.com/blog/ok']);
  });

  it('excludes pages that are not article-shaped', () => {
    const out = buildAtomFeed(
      [article({ path: '/blog/post' }), article({ path: '/about' }), article({ path: '/pricing' })],
      config,
    );
    expect(ids(out)).toEqual(['https://example.com/blog/post']);
  });

  it('includes an Article-typed page anywhere on the site, whatever its path', () => {
    const out = buildAtomFeed(
      [
        article({ path: '/news/one', jsonldTypes: ['NewsArticle'] }),
        article({ path: '/x/two', jsonldTypes: 'WebPage,BlogPosting' }), // as stored: comma-separated TEXT
        article({ path: '/y/three', jsonldTypes: ['WebPage', 'Product'] }),
      ],
      config,
    );
    expect(ids(out)).toEqual(['https://example.com/news/one', 'https://example.com/x/two']);
  });

  it('uses the INFERRED article section when none is configured', () => {
    const pages = [
      article({ path: '/news/one', jsonldTypes: ['Article'] }),
      article({ path: '/news/two', jsonldTypes: ['Article'] }),
      article({ path: '/news/three' }), // no JSON-LD, but a sibling in the section
      article({ path: '/about' }),
    ];
    const out = buildAtomFeed(pages, { ...config, articlePathPrefix: '' });
    expect(ids(out)).toEqual([
      'https://example.com/news/one',
      'https://example.com/news/two',
      'https://example.com/news/three',
    ]);
  });

  // The predicate is rules.ts's own, and an INFERRED section is narrowed to
  // pages shaped like the ones that taught us the section. Before 2026-08-12
  // this file applied a plain startsWith and listed the section index, its
  // pagination, its tag pages and a stray '/news/rss.xml' loc as articles.
  it('an INFERRED section excludes its index, pagination, tag pages and files', () => {
    const pages = [
      article({ path: '/news/one', jsonldTypes: ['Article'] }),
      article({ path: '/news/two', jsonldTypes: ['Article'] }),
      article({ path: '/news/three' }), // a real sibling: same depth, no extension
      article({ path: '/news/' }), // the section index
      article({ path: '/news/page/2' }), // pagination: deeper than any declaring page
      article({ path: '/news/tags/x' }), // a tag index, same shape as pagination
      article({ path: '/news/rss.xml' }), // a non-HTML loc, snapshotted in sitemap mode
    ];
    const out = buildAtomFeed(pages, { ...config, articlePathPrefix: '' });
    expect(ids(out)).toEqual([
      'https://example.com/news/one',
      'https://example.com/news/two',
      'https://example.com/news/three',
    ]);
  });

  // The other half of the same predicate: the operator's word is a plain
  // startsWith and always has been. Narrowing it here would silently drop a
  // site whose articles genuinely live at '/blog/2026/03/post'.
  it('a CONFIGURED prefix keeps the plain startsWith, depth and all', () => {
    const out = buildAtomFeed(
      [article({ path: '/blog/2026/03/deep' }), article({ path: '/blog/flat' })],
      config, // articlePathPrefix: '/blog/'
    );
    expect(ids(out)).toEqual(['https://example.com/blog/2026/03/deep', 'https://example.com/blog/flat']);
  });

  it('a CONFIGURED prefix wins over a cluster the crawl would have inferred', () => {
    const pages = [
      article({ path: '/news/one', jsonldTypes: ['Article'] }),
      article({ path: '/news/two', jsonldTypes: ['Article'] }),
      article({ path: '/blog/plain' }), // configured section, declares nothing
      article({ path: '/news/plain' }), // inferred section, declares nothing
    ];
    const out = buildAtomFeed(pages, config); // articlePathPrefix: '/blog/'
    // The two Article-typed pages still qualify on their own markup; the
    // undeclared /news/ sibling does NOT, because /blog/ is the operator's word.
    expect(ids(out)).toEqual([
      'https://example.com/news/one',
      'https://example.com/news/two',
      'https://example.com/blog/plain',
    ]);
  });

  it('dedupes by path, first occurrence wins', () => {
    const out = buildAtomFeed(
      [article({ path: '/blog/a', title: 'First' }), article({ path: '/blog/a', title: 'Second' })],
      config,
    );
    expect(ids(out)).toEqual(['https://example.com/blog/a']);
    expect(out).toContain('<title>First</title>');
  });

  it(`caps the feed at ${FEED_MAX_ENTRIES} entries, keeping the NEWEST`, () => {
    const pages = Array.from({ length: 120 }, (_, i) =>
      article({ path: `/blog/p${i}`, datePublished: new Date(Date.UTC(2020, 0, 1) + i * 86_400_000).toISOString() }),
    );
    const out = buildAtomFeed(pages, config);
    expect(out.match(/<entry>/g)).toHaveLength(FEED_MAX_ENTRIES);
    expect(ids(out)[0]).toBe('https://example.com/blog/p119');
    expect(ids(out).at(-1)).toBe('https://example.com/blog/p70');
  });
});

describe('buildAtomFeed — dates, the honesty rule', () => {
  it('orders entries newest first and dates the FEED with the newest entry', () => {
    const out = buildAtomFeed(
      [
        article({ path: '/blog/old', datePublished: '2020-01-01T00:00:00Z' }),
        article({ path: '/blog/new', datePublished: '2026-08-10T00:00:00Z' }),
        article({ path: '/blog/mid', datePublished: '2024-05-05T00:00:00Z' }),
      ],
      config,
    );
    expect(ids(out)).toEqual([
      'https://example.com/blog/new',
      'https://example.com/blog/mid',
      'https://example.com/blog/old',
    ]);
    expect(feedUpdated(out)).toBe('2026-08-10T00:00:00.000Z');
  });

  // The comparison is on instants, not strings: "same moment, other timezone"
  // must not sort as older just because its text starts with a smaller number.
  it('compares dates as instants, so an offset date sorts by when it happened', () => {
    const out = buildAtomFeed(
      [
        article({ path: '/blog/utc', datePublished: '2026-08-10T00:00:00Z' }),
        article({ path: '/blog/offset', datePublished: '2026-08-09T21:00:00-04:00' }), // = 2026-08-10T01:00Z
      ],
      config,
    );
    expect(ids(out)).toEqual(['https://example.com/blog/offset', 'https://example.com/blog/utc']);
    expect(updates(out)[0]).toBe('2026-08-10T01:00:00.000Z');
  });

  it('walks the fallback chain: datePublished → dateModified → lastmod', () => {
    const out = buildAtomFeed(
      [
        article({ path: '/blog/pub', datePublished: '2026-03-03T00:00:00Z', dateModified: '2026-04-04T00:00:00Z', lastmod: '2026-05-05' }),
        page({ path: '/blog/mod', dateModified: '2026-02-02T00:00:00Z', lastmod: '2026-05-05' }),
        page({ path: '/blog/last', lastmod: '2026-01-01' }),
      ],
      config,
    );
    expect(updates(out)).toEqual(['2026-03-03T00:00:00.000Z', '2026-02-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z']);
    // <published> exists only where a real datePublished did.
    expect(out.match(/<published>/g)).toHaveLength(1);
    expect(out).toContain('<published>2026-03-03T00:00:00.000Z</published>');
  });

  // THE rule this module exists to keep: no entry is stamped with "now".
  it('OMITS an article that carries no trustworthy date at all', () => {
    const out = buildAtomFeed(
      [page({ path: '/blog/dateless' }), page({ path: '/blog/junk', dateModified: 'last tuesday', lastmod: 'soon' }), article({ path: '/blog/dated' })],
      config,
    );
    expect(ids(out)).toEqual(['https://example.com/blog/dated']);
  });

  it('refuses a date-shaped string a lenient parser would have invented an answer for', () => {
    const out = buildAtomFeed([page({ path: '/blog/a', datePublished: '2026', lastmod: '0000-00-00' })], config);
    expect(out).not.toContain('<entry>');
  });
});

describe('the feed_xml resource field', () => {
  it('is pinned to /feed.xml with an Atom content type', () => {
    expect(fixedResourceSpec('feed_xml')).toEqual({ path: '/feed.xml', contentType: 'application/atom+xml; charset=utf-8' });
    expect(RESOURCE_FIELDS.has('feed_xml')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Fakes: enough D1/KV for generate → propose → approve → revert.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Tables = { runs: Row[]; snapshots: Row[]; proposals: Row[]; changes: Row[] };

function fakeDb(t: Tables) {
  const run = (sql: string, b: unknown[]) => {
    if (/INSERT INTO proposals/.test(sql)) {
      const [created_at, , path, field, current_value, proposed_value, rationale] = b;
      const row = { id: t.proposals.length + 1, created_at, path, field, current_value, proposed_value, rationale, model: 'manual', status: 'proposed' };
      t.proposals.push(row);
      return { first: row, all: [], meta: {} };
    }
    if (/SELECT id FROM proposals WHERE field = \? AND status = 'proposed'/.test(sql)) {
      return { first: t.proposals.find((p) => p.field === b[0] && p.status === 'proposed') ?? null, all: [], meta: {} };
    }
    if (/SELECT \* FROM proposals WHERE id = \? AND status = 'proposed'/.test(sql)) {
      return { first: t.proposals.find((p) => p.id === b[0] && p.status === 'proposed') ?? null, all: [], meta: {} };
    }
    if (/UPDATE proposals SET status = '(approved|rejected)'/.test(sql)) {
      const p = t.proposals.find((x) => x.id === b[b.length - 1]);
      if (p) p.status = /'approved'/.test(sql) ? 'approved' : 'rejected';
      return { first: null, all: [], meta: {} };
    }
    if (/UPDATE proposals SET status = 'reverted'/.test(sql)) {
      const c = t.changes.find((x) => x.id === b[0]);
      const p = t.proposals.find((x) => x.id === c?.proposal_id && x.status === 'approved');
      if (p) p.status = 'reverted';
      return { first: null, all: [], meta: {} };
    }
    if (/INSERT INTO changes/.test(sql)) {
      const [applied_at, path, field, old_value, new_value, source, proposal_id] = b;
      const row = { id: t.changes.length + 1, applied_at, path, field, old_value, new_value, source, proposal_id, reverted_at: null };
      t.changes.push(row);
      return { first: row, all: [], meta: {} };
    }
    // generateFeed's live-override read. Modelled faithfully including the
    // ORDER BY id — that ordering is what makes "the newest un-reverted change
    // wins" a real assertion below rather than an accident of insertion.
    if (/FROM changes\s+WHERE reverted_at IS NULL AND field IN/.test(sql)) {
      return {
        first: null,
        all: t.changes
          .filter((c) => c.reverted_at === null && (c.field === 'title' || c.field === 'description'))
          .sort((x, y) => (x.id as number) - (y.id as number))
          .map((c) => ({ path: c.path, field: c.field, newValue: c.new_value })),
        meta: {},
      };
    }
    if (/FROM changes WHERE id = \?/.test(sql)) return { first: t.changes.find((c) => c.id === b[0]) ?? null, all: [], meta: {} };
    if (/SELECT MAX\(id\) AS id FROM changes/.test(sql)) {
      const idsFor = t.changes.filter((c) => c.path === b[0] && c.field === b[1] && c.reverted_at === null).map((c) => c.id as number);
      return { first: { id: idsFor.length ? Math.max(...idsFor) : null }, all: [], meta: {} };
    }
    if (/UPDATE changes SET reverted_at/.test(sql)) {
      const c = t.changes.find((x) => x.id === b[1]);
      if (c) c.reverted_at = b[0];
      return { first: null, all: [], meta: {} };
    }
    if (/FROM crawl_runs WHERE ok = 1/.test(sql)) {
      const ok = t.runs.filter((r) => r.ok === 1);
      return { first: ok.length ? ok[ok.length - 1] : null, all: [], meta: {} };
    }
    if (/FROM page_snapshots WHERE run_id = \?/.test(sql)) {
      return { first: null, all: t.snapshots.filter((s) => s.run_id === b[0]), meta: {} };
    }
    throw new Error(`fakeDb: unhandled statement: ${sql}`);
  };
  const stmt = (sql: string, binds: unknown[] = []): any => ({
    bind: (...b: unknown[]) => stmt(sql, b),
    first: async () => run(sql, binds).first,
    all: async () => ({ results: run(sql, binds).all }),
    run: async () => run(sql, binds),
  });
  return { prepare: (sql: string) => stmt(sql) } as any;
}

function fakeKv(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    kv: {
      get: async (k: string) => store.get(k) ?? null,
      put: async (k: string, v: string) => void store.set(k, v),
      delete: async (k: string) => void store.delete(k),
    } as any,
  };
}

/** An origin fetcher answering /feed.xml with one canned response, recording the request. */
function fakeOrigin(res: { status: number; body: string; type?: string; location?: string } | { throws: true }) {
  const calls: { url: string; headers: Record<string, string>; redirect: string | undefined }[] = [];
  const originFetch = (async (url: any, init: any) => {
    calls.push({
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
      redirect: init?.redirect,
    });
    if ('throws' in res) throw new Error('connect ECONNREFUSED');
    const headers: Record<string, string> = {};
    if (res.type) headers['content-type'] = res.type;
    if (res.location) headers.location = res.location;
    return new Response(res.body, { status: res.status, headers });
  }) as unknown as typeof fetch;
  return { calls, originFetch };
}

/** The ordinary case: the origin has no feed of its own. */
const NO_ORIGIN_FEED = () => fakeOrigin({ status: 404, body: 'not found' });

const deps = (t: Partial<Tables> = {}, kvInit?: Record<string, string>, origin = NO_ORIGIN_FEED()) => {
  const tables: Tables = { runs: [], snapshots: [], proposals: [], changes: [], ...t };
  const { store, kv } = fakeKv(kvInit);
  return { tables, store, origin, deps: { db: fakeDb(tables), overrides: kv, config, originFetch: origin.originFetch } as any };
};

const snaps = (run_id: number, rows: Partial<FeedPage>[]) =>
  rows.map((r) => ({ run_id, ...article({ path: '/blog/x', ...(r as any) }) }));

// ---------------------------------------------------------------------------

describe('generateFeed', () => {
  it('reads the latest OK run, never a failed or in-flight one', async () => {
    const d = deps({
      runs: [{ id: 1, ok: 1 }, { id: 2, ok: 0 }, { id: 3, ok: 1 }],
      snapshots: [...snaps(1, [{ path: '/blog/old' }]), ...snaps(3, [{ path: '/blog/new' }])],
    });
    const r = await generateFeed(d.deps);
    expect(r).toMatchObject({ runId: 3, entries: 1 });
    expect(r.body).toContain('/blog/new');
    expect(r.body).not.toContain('/blog/old');
  });

  it('returns an empty feed when no crawl has succeeded', async () => {
    const r = await generateFeed(deps().deps);
    expect(r).toMatchObject({ entries: 0, runId: null });
    expect(r.body).not.toContain('<entry>');
  });

  it('counts only the entries the builder actually published', async () => {
    const d = deps({
      runs: [{ id: 1, ok: 1 }],
      snapshots: snaps(1, [{ path: '/blog/a' }, { path: '/blog/dateless', datePublished: null }, { path: '/about' }]),
    });
    expect(await generateFeed(d.deps)).toMatchObject({ entries: 1 });
  });
});

// ---------------------------------------------------------------------------
// Override-wins entry text. The crawl reads the ORIGIN; the edge serves the
// override. Before this, the feed published the pre-override copy while every
// reader saw the new one.
// ---------------------------------------------------------------------------

describe('generateFeed — the feed says what the site says', () => {
  /** A journal row, as applyOverride writes one. */
  const change = (id: number, path: string, field: string, new_value: string, reverted_at: string | null = null) =>
    ({ id, applied_at: '2026-08-01T00:00:00.000Z', path, field, old_value: null, new_value, source: 'proposal', proposal_id: null, reverted_at });

  const titles = (xml: string): string[] => [...xml.matchAll(/ {4}<title>([^<]*)<\/title>/g)].map((m) => m[1]);
  const summaries = (xml: string): string[] => [...xml.matchAll(/ {4}<summary>([^<]*)<\/summary>/g)].map((m) => m[1]);

  it('publishes the LIVE title, not the crawled one', async () => {
    const d = deps({
      runs: [{ id: 1, ok: 1 }],
      snapshots: snaps(1, [{ path: '/blog/a', title: 'Crawled title' }]),
      changes: [change(1, '/blog/a', 'title', 'Approved title — Example')],
    });
    expect(titles((await generateFeed(d.deps)).body)).toEqual(['Approved title — Example']);
  });

  it('publishes the LIVE description, not the crawled one', async () => {
    const d = deps({
      runs: [{ id: 1, ok: 1 }],
      snapshots: snaps(1, [{ path: '/blog/a', description: 'Crawled summary' }]),
      changes: [change(1, '/blog/a', 'description', 'Approved summary')],
    });
    expect(summaries((await generateFeed(d.deps)).body)).toEqual(['Approved summary']);
  });

  it('IGNORES a reverted change — the crawl value is live again', async () => {
    const d = deps({
      runs: [{ id: 1, ok: 1 }],
      snapshots: snaps(1, [{ path: '/blog/a', title: 'Crawled title', description: 'Crawled summary' }]),
      changes: [
        change(1, '/blog/a', 'title', 'Rolled back title', '2026-08-02T00:00:00.000Z'),
        change(2, '/blog/a', 'description', 'Rolled back summary', '2026-08-02T00:00:00.000Z'),
      ],
    });
    const body = (await generateFeed(d.deps)).body;
    expect(titles(body)).toEqual(['Crawled title']);
    expect(summaries(body)).toEqual(['Crawled summary']);
    expect(body).not.toContain('Rolled back');
  });

  it('takes the NEWEST un-reverted change when a path has several', async () => {
    const d = deps({
      runs: [{ id: 1, ok: 1 }],
      snapshots: snaps(1, [{ path: '/blog/a', title: 'Crawled title' }]),
      changes: [
        change(1, '/blog/a', 'title', 'First try'),
        change(2, '/blog/a', 'title', 'Second try'),
      ],
    });
    expect(titles((await generateFeed(d.deps)).body)).toEqual(['Second try']);
  });

  it('overlays only the field that was overridden', async () => {
    const d = deps({
      runs: [{ id: 1, ok: 1 }],
      snapshots: snaps(1, [{ path: '/blog/a', title: 'Crawled title', description: 'Crawled summary' }]),
      changes: [change(1, '/blog/a', 'title', 'Approved title')],
    });
    const body = (await generateFeed(d.deps)).body;
    expect(titles(body)).toEqual(['Approved title']);
    expect(summaries(body)).toEqual(['Crawled summary']);
  });

  it('changes NOTHING when the change is for a path the feed does not list', async () => {
    const base = deps({ runs: [{ id: 1, ok: 1 }], snapshots: snaps(1, [{ path: '/blog/a', title: 'Crawled title' }]) });
    const withChange = deps({
      runs: [{ id: 1, ok: 1 }],
      snapshots: snaps(1, [{ path: '/blog/a', title: 'Crawled title' }]),
      changes: [change(1, '/about', 'title', 'A title for a page that is not an article')],
    });
    expect((await generateFeed(withChange.deps)).body).toEqual((await generateFeed(base.deps)).body);
  });

  it('cannot RESURRECT a page the selection excluded', async () => {
    // Every reason a row is dropped, each with a live override on it. An
    // override edits text; it never makes a 404 or a dateless page an entry.
    const d = deps({
      runs: [{ id: 1, ok: 1 }],
      snapshots: snaps(1, [
        { path: '/blog/gone', status: 404 },
        { path: '/blog/hidden', noindex: 1 },
        { path: '/blog/broken', error: 'timeout' },
        { path: '/blog/dateless', datePublished: null },
        { path: '/about' },
      ]),
      changes: [
        change(1, '/blog/gone', 'title', 'Gone'),
        change(2, '/blog/hidden', 'title', 'Hidden'),
        change(3, '/blog/broken', 'title', 'Broken'),
        change(4, '/blog/dateless', 'title', 'Dateless'),
        change(5, '/about', 'title', 'About'),
      ],
    });
    const r = await generateFeed(d.deps);
    expect(r.entries).toBe(0);
    expect(r.body).not.toContain('<entry>');
  });

  it('ignores non-text fields — a canonical or jsonld change is not entry copy', async () => {
    const d = deps({
      runs: [{ id: 1, ok: 1 }],
      snapshots: snaps(1, [{ path: '/blog/a', title: 'Crawled title' }]),
      changes: [
        change(1, '/blog/a', 'canonical', 'https://example.com/blog/other'),
        change(2, '/blog/a', 'jsonld', '{"@type":"Article"}'),
        change(3, '/blog/a', 'og_image', 'https://example.com/i.png'),
      ],
    });
    const body = (await generateFeed(d.deps)).body;
    expect(titles(body)).toEqual(['Crawled title']);
    expect(body).not.toContain('og_image');
  });

  it('does not overlay DATES — an edited title is not a republication', async () => {
    const d = deps({
      runs: [{ id: 1, ok: 1 }],
      snapshots: snaps(1, [{ path: '/blog/a', datePublished: '2020-01-02T00:00:00.000Z', title: 'Old post' }]),
      changes: [change(1, '/blog/a', 'title', 'Freshly rewritten title')],
    });
    const body = (await generateFeed(d.deps)).body;
    expect(titles(body)).toEqual(['Freshly rewritten title']);
    expect(updates(body)).toEqual(['2020-01-02T00:00:00.000Z']);
  });

  it('escapes overridden text exactly as it escapes crawled text', async () => {
    const hostile = 'Bread & Butter <script>alert(1)</script> "quoted" &amp; encoded';
    const d = deps({
      runs: [{ id: 1, ok: 1 }],
      snapshots: snaps(1, [{ path: '/blog/a', title: 'Crawled title' }]),
      changes: [change(1, '/blog/a', 'title', hostile)],
    });
    const body = (await generateFeed(d.deps)).body;
    expect(body).not.toContain('<script>');
    // decodeEntities runs ONCE, then xmlEscape once: the literal `&` and the
    // `&amp;` the author typed both arrive as `&amp;`, and no `<` survives raw.
    expect(titles(body)).toEqual([
      'Bread &amp; Butter &lt;script&gt;alert(1)&lt;/script&gt; &quot;quoted&quot; &amp; encoded',
    ]);
  });

  it('an override on a listed page does not disturb its neighbours', async () => {
    const d = deps({
      runs: [{ id: 1, ok: 1 }],
      snapshots: snaps(1, [
        { path: '/blog/a', title: 'A', datePublished: '2026-08-03T00:00:00.000Z' },
        { path: '/blog/b', title: 'B', datePublished: '2026-08-02T00:00:00.000Z' },
      ]),
      changes: [change(1, '/blog/b', 'title', 'B, rewritten')],
    });
    const body = (await generateFeed(d.deps)).body;
    expect(titles(body)).toEqual(['A', 'B, rewritten']); // order untouched
    expect((await generateFeed(d.deps)).entries).toBe(2);
  });
});

describe('feedProposalBlockedReason — origin wins', () => {
  it('BLOCKS when the origin already serves an Atom feed', async () => {
    const origin = fakeOrigin({ status: 200, body: '<?xml version="1.0"?>\n<feed xmlns="http://www.w3.org/2005/Atom"></feed>' });
    expect(await feedProposalBlockedReason({ config, originFetch: origin.originFetch } as any)).toMatch(/already publishes a feed/);
  });

  it('BLOCKS on an RSS feed too — origin wins whatever the format', async () => {
    const origin = fakeOrigin({ status: 200, body: '<?xml version="1.0"?><rss version="2.0"><channel/></rss>' });
    expect(await feedProposalBlockedReason({ config, originFetch: origin.originFetch } as any)).toMatch(/already publishes a feed/);
  });

  it('does NOT block on a 200 HTML page — a SPA catch-all is not a feed', async () => {
    const origin = fakeOrigin({ status: 200, body: '<!doctype html><html><body>Page not found</body></html>' });
    expect(await feedProposalBlockedReason({ config, originFetch: origin.originFetch } as any)).toBeNull();
  });

  it('BLOCKS on an RSS 1.0 feed, whose root element is <rdf:RDF>', async () => {
    const origin = fakeOrigin({
      status: 200,
      body: `<?xml version="1.0"?>\n<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/"><channel/></rdf:RDF>`,
    });
    expect(await feedProposalBlockedReason({ config, originFetch: origin.originFetch } as any)).toMatch(/already publishes a feed/);
  });

  // RDF is a general format; only the RSS 1.0 namespace makes one a feed.
  it('does NOT block on an <rdf:RDF> document that is not RSS 1.0', async () => {
    const origin = fakeOrigin({
      status: 200,
      body: `<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><foaf:Person/></rdf:RDF>`,
    });
    expect(await feedProposalBlockedReason({ config, originFetch: origin.originFetch } as any)).toBeNull();
  });

  it('BLOCKS on a JSON Feed, which has no root element to read', async () => {
    const origin = fakeOrigin({
      status: 200,
      type: 'application/json',
      body: '{"version":"https://jsonfeed.org/version/1.1","title":"Example","items":[]}',
    });
    expect(await feedProposalBlockedReason({ config, originFetch: origin.originFetch } as any)).toMatch(/already publishes a feed/);
  });

  // Some feeds arrive unreadable as text (compressed, or a body we truncate
  // past); a declared feed content type is the server saying what it serves.
  it('BLOCKS on a declared feed content type even when the body reads as nothing', async () => {
    const origin = fakeOrigin({ status: 200, type: 'application/atom+xml; charset=utf-8', body: '' });
    expect(await feedProposalBlockedReason({ config, originFetch: origin.originFetch } as any)).toMatch(/already publishes a feed/);
  });

  // The expensive direction: a false positive BLOCKS the resource, and in a
  // host that hands the feed back that means DELETING a published feed. Custom
  // elements named after feeds are ordinary markup in a modern shell.
  it('does NOT block on an HTML shell containing <feed-widget> and <rss-icon>', async () => {
    const origin = fakeOrigin({
      status: 200,
      type: 'text/html; charset=utf-8',
      body: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Example</title>
<link rel="preload" href="/assets/app.js" as="script"></head>
<body><div id="root">
  <nav><rss-icon aria-hidden="true"></rss-icon><a href="/blog">Blog</a></nav>
  <feed-widget source="/api/posts" limit="5"></feed-widget>
</div><script src="/assets/app.js" type="module"></script></body></html>`,
    });
    expect(await feedProposalBlockedReason({ config, originFetch: origin.originFetch } as any)).toBeNull();
  });

  // A hop is a different URL: following one walks this fetch past a host's SSRF
  // gate, and whatever answers is not the file served from this path.
  it('does NOT follow a redirect, and treats one as "we couldn’t read it"', async () => {
    const origin = fakeOrigin({ status: 301, body: '', location: 'https://elsewhere.example/feed.xml' });
    expect(await feedProposalBlockedReason({ config, originFetch: origin.originFetch } as any)).toMatch(
      /couldn’t read your \/feed\.xml \(HTTP 301\)/,
    );
    expect(origin.calls[0].redirect).toBe('manual');
  });

  it('does NOT block on a 404 — that is the site we are here for', async () => {
    expect(await feedProposalBlockedReason({ config, originFetch: NO_ORIGIN_FEED().originFetch } as any)).toBeNull();
  });

  it('BLOCKS when the origin is unreadable — a 403 is not proof of absence', async () => {
    const origin = fakeOrigin({ status: 403, body: 'forbidden' });
    expect(await feedProposalBlockedReason({ config, originFetch: origin.originFetch } as any)).toMatch(/couldn’t read your \/feed\.xml \(HTTP 403\)/);
  });

  it('BLOCKS on a network error rather than publishing over what it could not see', async () => {
    const origin = fakeOrigin({ throws: true });
    expect(await feedProposalBlockedReason({ config, originFetch: origin.originFetch } as any)).toMatch(/couldn’t reach your site/);
  });

  // Without this header the check would read OUR OWN published feed back and
  // block the resource forever after the first publish.
  it('sends the resource bypass header, and asks the origin read host', async () => {
    const origin = NO_ORIGIN_FEED();
    await feedProposalBlockedReason({
      config: { ...config, originFetchBase: 'https://origin.example.net' },
      originFetch: origin.originFetch,
    } as any);
    expect(origin.calls[0].url).toBe('https://origin.example.net/feed.xml');
    expect(origin.calls[0].headers[BYPASS_HEADER]).toBe('resource');
  });
});

describe('createFeedProposal', () => {
  it('proposes the generated body with the live KV value as current_value', async () => {
    const live = JSON.stringify({ contentType: 'application/atom+xml; charset=utf-8', body: '<feed/>' });
    const d = deps({ runs: [{ id: 1, ok: 1 }], snapshots: snaps(1, [{ path: '/blog/a' }]) }, { [resourceKey('/feed.xml')]: live });
    expect(await createFeedProposal(d.deps)).toMatchObject({ ok: true, id: 1, status: 'proposed' });
    expect(d.tables.proposals[0]).toMatchObject({ path: '/feed.xml', field: 'feed_xml', current_value: '<feed/>' });
    expect(String(d.tables.proposals[0].proposed_value)).toContain('<id>https://example.com/blog/a</id>');
    expect(String(d.tables.proposals[0].rationale)).toBe('generated from the latest crawl (1 article)');
  });

  it('REFUSES when the origin already publishes a feed, without touching the DB', async () => {
    const origin = fakeOrigin({ status: 200, body: '<feed xmlns="http://www.w3.org/2005/Atom"/>' });
    const d = deps({ runs: [{ id: 1, ok: 1 }], snapshots: snaps(1, [{ path: '/blog/a' }]) }, undefined, origin);
    const err = await createFeedProposal(d.deps).catch((e) => e as ApiError);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect(d.tables.proposals).toHaveLength(0);
  });

  it('409s rather than publishing a feed with no entries', async () => {
    const d = deps({ runs: [{ id: 1, ok: 1 }], snapshots: snaps(1, [{ path: '/blog/a', datePublished: null }]) });
    const err = await createFeedProposal(d.deps).catch((e) => e as ApiError);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).message).toMatch(/no dated article pages/);
  });

  it('allows only one open feed proposal at a time', async () => {
    const d = deps({ runs: [{ id: 1, ok: 1 }], snapshots: snaps(1, [{ path: '/blog/a' }]) });
    await createFeedProposal(d.deps);
    await expect(createFeedProposal(d.deps)).rejects.toThrow(/already awaiting review/);
  });
});

describe('the feed rides the ordinary approval lifecycle', () => {
  const BODY = buildAtomFeed([article({ path: '/blog/a' })], config);

  it('approving publishes resource:/feed.xml with the pinned content type', async () => {
    const d = deps();
    await createProposal(d.deps, { path: '/feed.xml', field: 'feed_xml', value: BODY, currentValue: null }, () => null);
    await decideProposal(d.deps, 1, 'approve');
    expect(JSON.parse(d.store.get(resourceKey('/feed.xml'))!)).toEqual({
      contentType: 'application/atom+xml; charset=utf-8',
      body: BODY,
    });
  });

  it('reverting deletes the key and gives the origin its path back', async () => {
    const d = deps();
    await createProposal(d.deps, { path: '/feed.xml', field: 'feed_xml', value: BODY, currentValue: null }, () => null);
    await decideProposal(d.deps, 1, 'approve');
    expect(await revertById(d.deps, 1)).toMatchObject({ ok: true });
    expect(d.store.has(resourceKey('/feed.xml'))).toBe(false);
  });

  it('rejects a feed_xml proposal aimed at another path', async () => {
    await expect(
      createProposal(deps().deps, { path: '/atom.xml', field: 'feed_xml', value: BODY }, () => null),
    ).rejects.toThrow(/always published at \/feed\.xml/);
  });
});
