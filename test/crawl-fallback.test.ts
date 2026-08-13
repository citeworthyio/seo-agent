import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseRobotsRules, robotsAllows, normalizeLink, runCrawl, MAX_CRAWL_DEPTH, MAX_SNAPSHOT_TEXT } from '../src/crawl';
import { BYPASS_HEADER, BYPASS_RESOURCE } from '../src/robotstxt';
import { discoveryFindings } from '../src/rules';

const ORIGIN = 'https://example.com';

describe('parseRobotsRules', () => {
  it('takes the * group when no group names us', () => {
    const txt = 'User-agent: *\nDisallow: /admin/\nDisallow: /tmp\nAllow: /admin/public\n';
    expect(parseRobotsRules(txt, 'seo-agent')).toEqual({ allow: ['/admin/public'], disallow: ['/admin/', '/tmp'] });
  });

  it('a group naming us wins over the * group outright', () => {
    const txt = 'User-agent: *\nDisallow: /\n\nUser-agent: seo-agent\nDisallow: /private/\n';
    expect(parseRobotsRules(txt, 'seo-agent')).toEqual({ allow: [], disallow: ['/private/'] });
  });

  it('treats a blank Disallow as allow-all, and ignores comments and junk lines', () => {
    const txt = '# hello\nUser-agent: *\nDisallow:\nSitemap: https://example.com/sitemap.xml\nnot a directive\n';
    expect(parseRobotsRules(txt, 'seo-agent')).toEqual({ allow: [], disallow: [] });
  });

  it('merges consecutive user-agent lines that share one directive block', () => {
    const txt = 'User-agent: seo-agent\nUser-agent: OtherBot\nDisallow: /x\n';
    expect(parseRobotsRules(txt, 'seo-agent').disallow).toEqual(['/x']);
  });
});

describe('robotsAllows', () => {
  const rules = { allow: ['/admin/public'], disallow: ['/admin/', '/*.php', '/end$'] };

  it('blocks a prefix match and allows everything else', () => {
    expect(robotsAllows('/admin/secret', rules)).toBe(false);
    expect(robotsAllows('/blog/post', rules)).toBe(true);
  });

  it('lets the longer Allow beat a shorter Disallow', () => {
    expect(robotsAllows('/admin/public/page', rules)).toBe(true);
  });

  it('honours * and $ in patterns', () => {
    expect(robotsAllows('/a/b/c.php', rules)).toBe(false);
    expect(robotsAllows('/end', rules)).toBe(false);
    expect(robotsAllows('/end/more', rules)).toBe(true);
  });

  it('allows everything when there are no rules at all', () => {
    expect(robotsAllows('/anything', { allow: [], disallow: [] })).toBe(true);
  });
});

describe('normalizeLink', () => {
  const base = 'https://example.com/blog/post';

  it('resolves relative links against the page they were found on', () => {
    expect(normalizeLink('../about', base, ORIGIN)).toBe('https://example.com/about');
    expect(normalizeLink('/a', base, ORIGIN)).toBe('https://example.com/a');
  });

  it('strips the fragment so #anchors are not separate pages', () => {
    expect(normalizeLink('/a#top', base, ORIGIN)).toBe('https://example.com/a');
    expect(normalizeLink('#top', base, ORIGIN)).toBeNull();
  });

  it('rejects other origins, lookalikes and non-http schemes', () => {
    expect(normalizeLink('https://evil.net/a', base, ORIGIN)).toBeNull();
    expect(normalizeLink('https://example.com.evil.net/a', base, ORIGIN)).toBeNull();
    expect(normalizeLink('mailto:a@example.com', base, ORIGIN)).toBeNull();
    expect(normalizeLink('javascript:alert(1)', base, ORIGIN)).toBeNull();
  });

  it('rejects paths that name a non-HTML file, query string or not', () => {
    expect(normalizeLink('/logo.png', base, ORIGIN)).toBeNull();
    expect(normalizeLink('/feed.xml', base, ORIGIN)).toBeNull();
    expect(normalizeLink('/paper.pdf?v=2', base, ORIGIN)).toBeNull();
    expect(normalizeLink('/page.html', base, ORIGIN)).toBe('https://example.com/page.html');
  });
});

describe('discoveryFindings', () => {
  it('says nothing when the sitemap did its job', () => {
    expect(discoveryFindings({ mode: 'sitemap', reason: null, pages: 12 })).toEqual([]);
  });

  it('raises one low-severity sitemap_missing on / that names the reason and the page count', () => {
    const [f] = discoveryFindings({ mode: 'homepage_crawl', reason: 'no sitemap at /sitemap.xml (HTTP 404)', pages: 7 });
    expect(f).toMatchObject({ path: '/', rule: 'sitemap_missing', severity: 'low' });
    expect(f.detail).toContain('HTTP 404');
    expect(f.detail).toContain('7 pages');
  });
});

// --- runCrawl fallback -------------------------------------------------------
// The crawl parses with HTMLRewriter, which only exists on workerd. Stand in a
// minimal one that honours the two selectors the fallback depends on (the page
// title and its anchors) so the BFS bounds are exercised for real.
function stubHtmlRewriter() {
  class FakeRewriter {
    private handlers: [string, any][] = [];
    on(selector: string, handlers: any) {
      this.handlers.push([selector, handlers]);
      return this;
    }
    transform(res: Response) {
      const self = this;
      return {
        async arrayBuffer() {
          const html = await res.text();
          for (const [selector, h] of self.handlers) {
            if (selector === 'head > title' && h.text) {
              const m = html.match(/<title>([^<]*)<\/title>/);
              if (m) h.text({ text: m[1] });
            }
            if (selector === 'a[href]' && h.element) {
              for (const tag of html.match(/<a\b[^>]*>/g) ?? []) {
                h.element({
                  getAttribute: (name: string) => tag.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? null,
                });
              }
            }
            // Document order is the whole contract here — the crawl keeps the
            // FIRST feed alternate — so the stub hands them over in source
            // order, which is what String.match(/g) gives.
            if (selector === 'link[rel="alternate"]' && h.element) {
              for (const tag of html.match(/<link\b[^>]*rel="alternate"[^>]*>/g) ?? []) {
                h.element({ getAttribute: (name: string) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? null });
              }
            }
            if (selector === 'meta[name="robots"]' && h.element) {
              for (const tag of html.match(/<meta\b[^>]*name="robots"[^>]*>/g) ?? []) {
                h.element({ getAttribute: (name: string) => tag.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? null });
              }
            }
          }
          return new ArrayBuffer(0);
        },
      };
    }
  }
  vi.stubGlobal('HTMLRewriter', FakeRewriter);
}

const page = (body: string) => new Response(`<html><head><title>t</title></head><body>${body}</body></html>`, {
  status: 200,
  headers: { 'content-type': 'text/html' },
});

/** Deps whose D1 swallows the snapshot writes and records nothing we assert on. */
function fakeDeps(pageCap = 50) {
  return {
    db: {
      prepare: () => ({ bind: () => ({ run: async () => ({}) }) }),
      batch: async () => [],
    },
    config: { siteUrl: ORIGIN, pageCap },
  } as any;
}

/** Serve a site as a path -> html map, plus optional sitemap/robots responses. */
function serve(site: Record<string, string>, opts: { sitemap?: Response; robots?: string } = {}) {
  const fn = vi.fn(async (input: RequestInfo) => {
    const url = new URL(String(input));
    if (url.pathname === '/sitemap.xml') return opts.sitemap ?? new Response('nope', { status: 404 });
    if (url.pathname === '/robots.txt') {
      return opts.robots === undefined ? new Response('nope', { status: 404 }) : new Response(opts.robots, { status: 200 });
    }
    const body = site[url.pathname];
    if (body === undefined) return new Response('missing', { status: 404, headers: { 'content-type': 'text/html' } });
    return page(body);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

const pathsOf = (snapshots: { path: string }[]) => snapshots.map((s) => s.path).sort();

describe('runCrawl homepage-crawl fallback', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('crawls from / when there is no sitemap, and reports the discovery mode', async () => {
    stubHtmlRewriter();
    serve({
      '/': '<a href="/a">a</a><a href="/b">b</a>',
      '/a': '<a href="/c">c</a>',
      '/b': '',
      '/c': '',
    });
    const { snapshots, discovery } = await runCrawl(fakeDeps(), 1);
    expect(pathsOf(snapshots)).toEqual(['/', '/a', '/b', '/c']);
    expect(discovery).toMatchObject({ mode: 'homepage_crawl', pages: 4 });
    expect(discovery.reason).toContain('HTTP 404');
  });

  it('still prefers the sitemap when there is one, and reports mode=sitemap', async () => {
    stubHtmlRewriter();
    serve(
      { '/': '<a href="/a">a</a>', '/only': '' },
      { sitemap: new Response('<urlset><url><loc>https://example.com/only</loc></url></urlset>', { status: 200 }) }
    );
    const { snapshots, discovery } = await runCrawl(fakeDeps(), 1);
    expect(pathsOf(snapshots)).toEqual(['/only']);
    expect(discovery).toEqual({ mode: 'sitemap', reason: null, pages: 1 });
  });

  // v1.19.1. Since v1.19.0 we can PUBLISH a /sitemap.xml at the edge, which the
  // injector serves before the origin. Discovery must never read that back: it
  // would run the crawl off a page list we wrote, resolve `sitemap_missing`
  // because "a sitemap parses" (ours), and freeze the file it stopped offering
  // to regenerate. The bypass header keeps the question about the SITE.
  it('asks the ORIGIN for the sitemap, bypassing any sitemap WE publish', async () => {
    stubHtmlRewriter();
    const fetchMock = serve(
      { '/': '', '/only': '' },
      { sitemap: new Response('<urlset><url><loc>https://example.com/only</loc></url></urlset>', { status: 200 }) },
    );
    await runCrawl(fakeDeps(), 1);
    const call = fetchMock.mock.calls.find(([i]) => String(i).endsWith('/sitemap.xml'));
    expect(call).toBeDefined();
    expect((call![1] as RequestInit & { headers: Record<string, string> }).headers[BYPASS_HEADER]).toBe(BYPASS_RESOURCE);
  });

  // The page fetches deliberately do NOT bypass: a page must be snapshotted as
  // a crawler receives it, overrides and all — that is what the rules judge.
  it('does NOT bypass on the page fetches themselves', async () => {
    stubHtmlRewriter();
    const fetchMock = serve({ '/': '' });
    await runCrawl(fakeDeps(), 1);
    const pageCall = fetchMock.mock.calls.find(([i]) => String(i) === `${ORIGIN}/`);
    expect(pageCall).toBeDefined();
    expect((pageCall![1] as RequestInit & { headers: Record<string, string> }).headers[BYPASS_HEADER]).toBeUndefined();
  });

  it('falls back when the sitemap is present but parses to zero URLs', async () => {
    stubHtmlRewriter();
    serve({ '/': '' }, { sitemap: new Response('<urlset></urlset>', { status: 200 }) });
    const { discovery } = await runCrawl(fakeDeps(), 1);
    expect(discovery.mode).toBe('homepage_crawl');
    expect(discovery.reason).toContain('no usable URLs');
  });

  it('falls back when the sitemap fetch throws', async () => {
    stubHtmlRewriter();
    const site = { '/': '' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo) => {
        const url = new URL(String(input));
        if (url.pathname === '/sitemap.xml') throw new Error('connect ECONNREFUSED');
        if (url.pathname === '/robots.txt') return new Response('nope', { status: 404 });
        return page(site[url.pathname as keyof typeof site] ?? '');
      })
    );
    const { discovery } = await runCrawl(fakeDeps(), 1);
    expect(discovery.mode).toBe('homepage_crawl');
    expect(discovery.reason).toContain('ECONNREFUSED');
  });

  it('honours robots.txt Disallow while crawling', async () => {
    stubHtmlRewriter();
    serve(
      { '/': '<a href="/ok">ok</a><a href="/private/x">no</a>', '/ok': '', '/private/x': '' },
      { robots: 'User-agent: *\nDisallow: /private/\n' }
    );
    const { snapshots } = await runCrawl(fakeDeps(), 1);
    expect(pathsOf(snapshots)).toEqual(['/', '/ok']);
  });

  it('skips rel=nofollow links, and every link on a meta-robots nofollow page', async () => {
    stubHtmlRewriter();
    serve({
      '/': '<a href="/keep">k</a><a href="/skip" rel="nofollow">s</a><a href="/dead-end">d</a>',
      '/keep': '',
      '/skip': '',
      '/dead-end': '<meta name="robots" content="nofollow"><a href="/beyond">b</a>',
      '/beyond': '',
    });
    const { snapshots } = await runCrawl(fakeDeps(), 1);
    expect(pathsOf(snapshots)).toEqual(['/', '/dead-end', '/keep']);
  });

  it('stops at MAX_CRAWL_DEPTH levels below the homepage', async () => {
    stubHtmlRewriter();
    const site: Record<string, string> = { '/': '<a href="/d1">1</a>' };
    for (let i = 1; i <= MAX_CRAWL_DEPTH + 2; i++) site[`/d${i}`] = `<a href="/d${i + 1}">n</a>`;
    serve(site);
    const { snapshots } = await runCrawl(fakeDeps(), 1);
    // depth 0 is '/', so MAX_CRAWL_DEPTH more levels are reachable.
    expect(snapshots).toHaveLength(MAX_CRAWL_DEPTH + 1);
    expect(pathsOf(snapshots)).not.toContain(`/d${MAX_CRAWL_DEPTH + 1}`);
  });

  it('never fetches more than the page cap, however many links a trap generates', async () => {
    stubHtmlRewriter();
    // The classic infinite calendar: every month links to the next one.
    const fetchMock = vi.fn(async (input: RequestInfo) => {
      const url = new URL(String(input));
      if (url.pathname === '/sitemap.xml' || url.pathname === '/robots.txt') return new Response('nope', { status: 404 });
      const n = Number(url.searchParams.get('m') ?? 0);
      return page(`<a href="/calendar?m=${n + 1}">next</a><a href="/calendar?m=${n + 2}">skip</a>`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { snapshots } = await runCrawl(fakeDeps(5), 1);
    expect(snapshots.length).toBeLessThanOrEqual(5);
    // Bounded by the cap AND by the depth — the trap cannot outrun either.
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(5 + 2);
  });

  it('follows a same-origin redirect on / without snapshotting the hop', async () => {
    stubHtmlRewriter();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo) => {
        const url = new URL(String(input));
        if (url.pathname === '/sitemap.xml' || url.pathname === '/robots.txt') return new Response('nope', { status: 404 });
        if (url.pathname === '/') return new Response(null, { status: 301, headers: { location: 'https://example.com/home' } });
        return page('');
      })
    );
    const { snapshots } = await runCrawl(fakeDeps(), 1);
    expect(pathsOf(snapshots)).toEqual(['/home']);
  });

  it('throws only when BOTH the sitemap and the homepage crawl come up empty', async () => {
    stubHtmlRewriter();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 404 })));
    await expect(runCrawl(fakeDeps(), 1)).rejects.toThrow(/no pages were reachable/);
  });
});

// --- body text through the real crawl path ----------------------------------
// End-to-end (fetch -> fetchPage -> snapshot -> INSERT binds): the extraction is
// a pure pass over the buffered HTML, so it runs for real here even though the
// rewriter beside it is a stand-in.
/** Serve ONE page verbatim (not wrapped by `page()`) as the sitemap's only URL. */
function serveOne(html: string) {
  stubHtmlRewriter();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo) => {
      const url = new URL(String(input));
      if (url.pathname === '/sitemap.xml') {
        return new Response('<urlset><url><loc>https://example.com/p</loc></url></urlset>', { status: 200 });
      }
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
    })
  );
}

/** Deps that keep every bind row, so we can assert what actually reaches D1. */
function recordingDeps() {
  const rows: unknown[][] = [];
  return {
    rows,
    deps: {
      db: {
        prepare: (sql: string) => ({
          bind: (...b: unknown[]) => {
            if (sql.includes('INSERT INTO page_snapshots')) rows.push(b);
            return { run: async () => ({}) };
          },
        }),
        batch: async () => [],
      },
      config: { siteUrl: ORIGIN, pageCap: 50 },
    } as any,
  };
}

/**
 * The INSERT's bind order, so these tests can ask for a column BY NAME.
 * They used to count backwards from the end of the array, which meant every
 * new snapshot column silently re-aimed assertions at the wrong values (adding
 * `feed_href` broke seven of them at once). A mismatch here is itself the
 * signal that the INSERT changed shape.
 */
const SNAPSHOT_COLUMNS = [
  'run_id', 'path', 'status', 'title', 'description', 'canonical', 'og_image', 'og_type',
  'jsonld_types', 'noindex', 'lastmod', 'error', 'fetched_at', 'text', 'word_count',
  'date_published', 'date_modified', 'author', 'feed_href',
] as const;
const bindOf = (row: unknown[], name: (typeof SNAPSHOT_COLUMNS)[number]) => {
  // If this list and the INSERT ever disagree, say so here rather than letting
  // every assertion below read a neighbouring column's value.
  expect(row).toHaveLength(SNAPSHOT_COLUMNS.length);
  return row[SNAPSHOT_COLUMNS.indexOf(name)];
};

describe('runCrawl body-text snapshot', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('captures a content page and writes text + word_count to D1', async () => {
    serveOne(`<html><head><title>Caching</title></head><body>
      <h1>How caching works</h1>
      <style>.hero{color:red}</style>
      <p>Edge caches keep copies close to readers.</p>
      <script>window.analytics("LEAKED");</script>
    </body></html>`);
    const { rows, deps } = recordingDeps();
    const { snapshots } = await runCrawl(deps, 1);
    expect(snapshots[0].text).toBe('How caching works Edge caches keep copies close to readers.');
    expect(snapshots[0].wordCount).toBe(10);
    expect([bindOf(rows[0], 'text'), bindOf(rows[0], 'word_count')]).toEqual([snapshots[0].text, 10]);
    expect(String(rows[0])).not.toContain('LEAKED');
  });

  it('reads a JS shell as no text at all', async () => {
    serveOne(`<html><head><title>App</title><meta name="description" content="An app"></head>
      <body><div id="root"></div><script src="/bundle.js"></script></body></html>`);
    const { snapshots } = await runCrawl(recordingDeps().deps, 1);
    expect(snapshots[0].title).toBe('App'); // head metadata still snapshotted
    expect(snapshots[0].text).toBeNull();
    expect(snapshots[0].wordCount).toBe(0);
  });

  it('caps an oversized page but keeps the word count honest', async () => {
    const words = 3000;
    serveOne(`<html><body><p>${Array.from({ length: words }, () => 'word').join(' ')}</p></body></html>`);
    const { snapshots } = await runCrawl(recordingDeps().deps, 1);
    expect(snapshots[0].wordCount).toBe(words);
    expect(snapshots[0].text!.length).toBeLessThanOrEqual(MAX_SNAPSHOT_TEXT);
  });

  it('leaves text NULL and word_count 0 on a non-HTML response', async () => {
    stubHtmlRewriter();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo) => {
        const url = new URL(String(input));
        if (url.pathname === '/sitemap.xml') {
          return new Response('<urlset><url><loc>https://example.com/p</loc></url></urlset>', { status: 200 });
        }
        return new Response('word word word', { status: 200, headers: { 'content-type': 'text/plain' } });
      })
    );
    const { snapshots } = await runCrawl(recordingDeps().deps, 1);
    expect(snapshots[0]).toMatchObject({ text: null, wordCount: 0 });
  });
});

// --- Article JSON-LD dates and byline ---------------------------------------
// Same end-to-end path: what the crawl writes into the last three INSERT binds
// (date_published, date_modified, author) is what the feed will later print, so
// these assert the stored row, not the parse in isolation.
describe('runCrawl article JSON-LD', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** The three article binds, in INSERT order. */
  const articleBinds = (row: unknown[]) =>
    [bindOf(row, 'date_published'), bindOf(row, 'date_modified'), bindOf(row, 'author')];

  /** A page whose only ld+json block is `json` (given verbatim, so tests can malform it). */
  const ldPage = (json: string) =>
    `<html><head><title>Post</title><script type="application/ld+json">${json}</script></head>
     <body><p>Body copy.</p></body></html>`;

  it('stores an Article node’s dates and author, normalized to ISO', async () => {
    serveOne(ldPage(`{"@context":"https://schema.org","@type":"Article","headline":"A",
      "datePublished":"2026-03-01T09:30:00+02:00","dateModified":"2026-03-04","author":"Ada Lovelace"}`));
    const { rows, deps } = recordingDeps();
    const { snapshots } = await runCrawl(deps, 1);
    expect(articleBinds(rows[0])).toEqual(['2026-03-01T07:30:00.000Z', '2026-03-04T00:00:00.000Z', 'Ada Lovelace']);
    expect(snapshots[0].datePublished).toBe('2026-03-01T07:30:00.000Z');
  });

  it('finds the Article inside an @graph, and takes a Person author’s name', async () => {
    serveOne(ldPage(`{"@context":"https://schema.org","@graph":[
      {"@type":"WebSite","name":"Site"},
      {"@type":["BlogPosting","CreativeWork"],"datePublished":"2026-01-02T00:00:00Z",
       "author":{"@type":"Person","name":"Grace Hopper"}}]}`));
    const { rows, deps } = recordingDeps();
    await runCrawl(deps, 1);
    expect(articleBinds(rows[0])).toEqual(['2026-01-02T00:00:00.000Z', null, 'Grace Hopper']);
  });

  it('reads an entity-escaped block, and takes the first name of an author array', async () => {
    serveOne(ldPage(`{&quot;@type&quot;:&quot;NewsArticle&quot;,&quot;datePublished&quot;:&quot;2026-02-02&quot;,
      &quot;author&quot;:[{&quot;@type&quot;:&quot;Person&quot;,&quot;name&quot;:&quot;First Writer&quot;},
      {&quot;@type&quot;:&quot;Person&quot;,&quot;name&quot;:&quot;Second Writer&quot;}]}`));
    const { rows, deps } = recordingDeps();
    await runCrawl(deps, 1);
    expect(articleBinds(rows[0])).toEqual(['2026-02-02T00:00:00.000Z', null, 'First Writer']);
  });

  it('drops a date it cannot parse rather than passing it through', async () => {
    serveOne(ldPage(`{"@type":"Article","datePublished":"yesterday","dateModified":"0000-00-00","author":42}`));
    const { rows, deps } = recordingDeps();
    await runCrawl(deps, 1);
    expect(articleBinds(rows[0])).toEqual([null, null, null]);
  });

  // A LENIENT parser answers both of these, and the invented instant used to be
  // stored as a confident ISO string that feed.ts's own W3C_DATE gate could no
  // longer tell apart from a real one. NULL is the designed answer.
  it('drops a date a lenient parser would have invented an answer for', async () => {
    serveOne(ldPage(`{"@type":"Article","datePublished":"2024","dateModified":"March 5, 2020","author":"A Writer"}`));
    const { rows, deps } = recordingDeps();
    await runCrawl(deps, 1);
    expect(articleBinds(rows[0])).toEqual([null, null, 'A Writer']);
  });

  it('writes nulls for a page whose JSON-LD declares no Article', async () => {
    serveOne(ldPage(`{"@type":"WebPage","datePublished":"2026-05-05","author":"Someone Else"}`));
    const { rows, deps } = recordingDeps();
    await runCrawl(deps, 1);
    expect(articleBinds(rows[0])).toEqual([null, null, null]);
  });

  it('skips a malformed block without crashing, and still reads the good one after it', async () => {
    serveOne(`<html><head><title>Post</title>
      <script type="application/ld+json">{ this is not json at all </script>
      <script type="application/ld+json">{"@type":"Article","datePublished":"2026-04-04","author":"Alan Turing"}</script>
      </head><body><p>Body copy.</p></body></html>`);
    const { rows, deps } = recordingDeps();
    await runCrawl(deps, 1);
    expect(articleBinds(rows[0])).toEqual(['2026-04-04T00:00:00.000Z', null, 'Alan Turing']);
  });

  it('takes the FIRST Article when a page carries several (its own, then recirculation)', async () => {
    serveOne(ldPage(`[{"@type":"Article","datePublished":"2026-06-06","author":"This Page"},
      {"@type":"Article","datePublished":"2020-01-01","author":"Related Post"}]`));
    const { rows, deps } = recordingDeps();
    await runCrawl(deps, 1);
    expect(articleBinds(rows[0])).toEqual(['2026-06-06T00:00:00.000Z', null, 'This Page']);
  });

  it('writes nulls for a page with no JSON-LD at all', async () => {
    serveOne('<html><head><title>Plain</title></head><body><p>Body copy.</p></body></html>');
    const { rows, deps } = recordingDeps();
    await runCrawl(deps, 1);
    expect(articleBinds(rows[0])).toEqual([null, null, null]);
  });
});

// --- advertised feed capture -------------------------------------------------
// The crawl records the feed a page advertises, so the managed feed (and the
// hand-back that retires it) can ask "does this site already have one?" of the
// pages themselves rather than only of /feed.xml. Driven through runCrawl so
// the selector, the first-wins guard and the snapshot field are all real; the
// stub rewriter matches link tags anywhere in the document, so `serve` bodies
// stand in for heads here.
describe('runCrawl — the feed a page advertises', () => {
  afterEach(() => vi.unstubAllGlobals());

  const feedHrefs = async (site: Record<string, string>) => {
    stubHtmlRewriter();
    serve(site);
    const { snapshots } = await runCrawl(fakeDeps(), 1);
    return Object.fromEntries(snapshots.map((s) => [s.path, s.feedHref]));
  };

  it('captures a same-origin Atom advertisement as a path', async () => {
    const got = await feedHrefs({ '/': '<link rel="alternate" type="application/atom+xml" href="/feed.xml">' });
    expect(got['/']).toBe('/feed.xml');
  });

  it('is null when the page advertises no feed at all', async () => {
    expect((await feedHrefs({ '/': '<p>no links here</p>' }))['/']).toBeNull();
  });

  it('keeps a cross-origin advertisement absolute', async () => {
    const got = await feedHrefs({
      '/': '<link rel="alternate" type="application/rss+xml" href="https://feeds.example.net/site.xml">',
    });
    expect(got['/']).toBe('https://feeds.example.net/site.xml');
  });

  it('keeps the FIRST feed link when a page advertises several', async () => {
    const got = await feedHrefs({
      '/': [
        '<link rel="alternate" type="application/atom+xml" href="/atom.xml">',
        '<link rel="alternate" type="application/rss+xml" href="/rss.xml">',
        '<link rel="alternate" type="application/feed+json" href="/feed.json">',
      ].join(''),
    });
    expect(got['/']).toBe('/atom.xml');
  });

  it('IGNORES non-feed alternates, and a later feed link still wins over them', async () => {
    // The hreflang link comes first in document order and must not be captured
    // — nor may it "win" the first-match slot and lock out the real feed.
    const got = await feedHrefs({
      '/': [
        '<link rel="alternate" hreflang="fr" href="/fr/">',
        '<link rel="alternate" type="text/markdown" href="/index.md">',
        '<link rel="alternate" type="application/rss+xml" href="/rss.xml">',
      ].join(''),
    });
    expect(got['/']).toBe('/rss.xml');
  });

  it('is null when every alternate on the page is an hreflang', async () => {
    const got = await feedHrefs({
      '/': '<link rel="alternate" hreflang="fr" href="/fr/"><link rel="alternate" hreflang="de" href="/de/">',
    });
    expect(got['/']).toBeNull();
  });

  it('reaches D1 in the feed_href column', async () => {
    stubHtmlRewriter();
    serve({ '/': '<link rel="alternate" type="application/atom+xml" href="/feed.xml">' });
    const { rows, deps } = recordingDeps();
    await runCrawl(deps, 1);
    expect(bindOf(rows[0], 'feed_href')).toBe('/feed.xml');
  });

  it('is recorded per page, not per site', async () => {
    const got = await feedHrefs({
      '/': '<a href="/blog/a"></a><a href="/plain"></a><link rel="alternate" type="application/atom+xml" href="/feed.xml">',
      '/blog/a': '<link rel="alternate" type="application/rss+xml" href="/blog/rss.xml">',
      '/plain': '<p>nothing</p>',
    });
    expect(got).toEqual({ '/': '/feed.xml', '/blog/a': '/blog/rss.xml', '/plain': null });
  });
});
