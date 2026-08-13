/**
 * Sitemap-driven self-crawl. Fetches every URL in the site's sitemap, parses
 * the delivered <head> with HTMLRewriter, and snapshots what crawlers actually
 * received into D1. The snapshot diff (vs the previous run) is what detects
 * new pages — including future-dated articles that go live at UTC midnight
 * with no deploy event.
 *
 * When the site has no usable sitemap (missing, empty, or unparseable), the
 * crawl does NOT fail: it falls back to a bounded same-origin breadth-first
 * link crawl from `/`. Small sites without a sitemap are exactly the ones that
 * need an audit most. The run records which discovery mode ran so a host can
 * say so honestly, and `sitemap_missing` opens as a finding in its own right.
 */

import type { AgentDeps } from './deps.js';
import { BYPASS_HEADER, BYPASS_RESOURCE } from './robotstxt.js';
import { decodeEntities } from './rules.js';
// The one date grammar. Declared in sitemap.ts, where it first had to gate a
// stranger's <lastmod>; a declared JSON-LD date is the same problem.
import { W3C_DATE } from './sitemap.js';
import { VERSION } from './version.js';

const USER_AGENT = `seo-agent/${VERSION} (self-audit; +https://github.com/citeworthyio/seo-agent)`;

/**
 * DISCOVERY MUST READ THE ORIGIN'S SITEMAP, NEVER OUR OWN (v1.19.1).
 *
 * Since v1.19.0 the agent can publish a generated `/sitemap.xml` as a resource
 * override, which the injector serves BEFORE the origin. Without this header
 * the very next crawl would fetch that file back — and three things would go
 * wrong at once: discovery would run off a page list we wrote (so a page the
 * site added but nothing links to could never be discovered again), the
 * `sitemap_missing` finding would resolve because "a sitemap parses" (it is
 * ours), and the offer to REGENERATE would vanish while the stale file kept
 * serving. The bypass keeps the question honest: does the SITE serve a usable
 * sitemap? Origin-wins is decided on the origin's own answer, always.
 */
const SITEMAP_FETCH_HEADERS = { 'user-agent': USER_AGENT, [BYPASS_HEADER]: BYPASS_RESOURCE };
const FETCH_CONCURRENCY = 5;
const PAGE_TIMEOUT_MS = 15_000;
// <sitemapindex> fan-out: fetch at most this many same-origin child sitemaps and
// keep at most this many total URLs across them (guards the subrequest budget).
const MAX_CHILD_SITEMAPS = 50;
const MAX_TOTAL_ENTRIES = 2000;
const SNAPSHOT_BATCH_SIZE = 500; // D1 statements per batch (repo convention, see gsc.ts)
const SNAPSHOT_RETENTION_DAYS = 90;

// --- Homepage-crawl fallback bounds -----------------------------------------
// Every one of these is a hard stop, and together they are what makes crawling
// an unknown site safe: an infinite link space (calendars, faceted filters,
// session ids) can cost at most MAX_CRAWL_DEPTH levels and `cap` fetches before
// the crawl ends, because the frontier is only ever grown out of a `seen` set
// that is itself capped at `cap`.
export const MAX_CRAWL_DEPTH = 3; // levels below `/` — the homepage is depth 0
const MAX_LINKS_PER_PAGE = 200; // ignore the tail of a link-bomb page
// Extensions we never fetch as pages. Belt to the content-type braces in
// fetchPage: this one saves the subrequest, that one saves the parse.
const NON_HTML_EXT =
  /\.(?:jpe?g|png|gif|webp|avif|bmp|ico|svg|css|js|mjs|cjs|map|json|xml|rss|atom|txt|pdf|zip|gz|tgz|bz2|7z|rar|dmg|exe|apk|mp[34g]|m4[av]|wav|ogg|oga|webm|mov|avi|mkv|woff2?|ttf|otf|eot|csv|tsv|xlsx?|docx?|pptx?)$/i;

export type DiscoveryMode = 'sitemap' | 'homepage_crawl';
/**
 * How this run found its URLs. `reason` is non-null only in homepage_crawl mode
 * and says what was wrong with the sitemap, in the words a host can show a user.
 */
export type Discovery = { mode: DiscoveryMode; reason: string | null; pages: number };

export type RobotsRules = { allow: string[]; disallow: string[] };

/**
 * Parse robots.txt into the allow/disallow patterns that bind ONE agent.
 * Group selection follows the standard: if any group names our agent token
 * explicitly, only those groups apply; otherwise the `*` groups do. A blank
 * `Disallow:` is the "allow everything" idiom and contributes no pattern.
 * Exported for tests.
 */
export function parseRobotsRules(txt: string, agent: string): RobotsRules {
  const wanted = agent.toLowerCase();
  // Collect every group as (agents, directives). Consecutive User-agent lines
  // share the directives that follow them.
  const groups: { agents: string[]; allow: string[]; disallow: string[] }[] = [];
  let current: { agents: string[]; allow: string[]; disallow: string[] } | null = null;
  let sawDirective = false;
  for (const rawLine of txt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === 'user-agent') {
      if (!current || sawDirective) {
        current = { agents: [], allow: [], disallow: [] };
        groups.push(current);
        sawDirective = false;
      }
      current.agents.push(value.toLowerCase());
      continue;
    }
    if (field !== 'allow' && field !== 'disallow') continue;
    if (!current) continue; // directive before any User-agent line: not ours to apply
    sawDirective = true;
    if (field === 'disallow' && value === '') continue; // "Disallow:" = allow all
    if (value === '') continue;
    current[field].push(value);
  }

  const named = groups.filter((g) => g.agents.some((a) => a !== '*' && wanted.includes(a)));
  const applicable = named.length > 0 ? named : groups.filter((g) => g.agents.includes('*'));
  return {
    allow: applicable.flatMap((g) => g.allow),
    disallow: applicable.flatMap((g) => g.disallow),
  };
}

/** Length of the match a robots pattern makes on `path`, or -1 for no match. */
function robotsMatchLength(path: string, pattern: string): number {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const rx = new RegExp(
    '^' + body.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + (anchored ? '$' : ''),
    ''
  );
  return rx.test(path) ? body.replace(/\*/g, '').length : -1;
}

/**
 * Standard precedence: the longest matching pattern wins, and Allow beats
 * Disallow on an equal-length tie. Exported for tests.
 */
export function robotsAllows(path: string, rules: RobotsRules): boolean {
  let bestDisallow = -1;
  for (const p of rules.disallow) bestDisallow = Math.max(bestDisallow, robotsMatchLength(path, p));
  if (bestDisallow < 0) return true;
  let bestAllow = -1;
  for (const p of rules.allow) bestAllow = Math.max(bestAllow, robotsMatchLength(path, p));
  return bestAllow >= bestDisallow;
}

/**
 * Resolve one discovered href against the page it was found on, and return the
 * URL we would crawl — or null when we would not. Rejects other origins, other
 * schemes (mailto:/tel:/javascript:), and paths that name a non-HTML file.
 * Fragments are stripped, so `/a` and `/a#top` are one URL, not two.
 * Exported for tests.
 */
export function normalizeLink(href: string, base: string, origin: string): string | null {
  const raw = href.trim();
  if (!raw || raw.startsWith('#')) return null;
  let u: URL;
  try {
    u = new URL(raw, base);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.origin !== new URL(origin).origin) return null;
  if (NON_HTML_EXT.test(u.pathname)) return null;
  u.hash = '';
  return u.toString();
}

export type PageSnapshot = {
  path: string;
  status: number;
  title: string | null;
  description: string | null;
  canonical: string | null;
  /**
   * The feed THIS PAGE ADVERTISES — the href of its first feed-typed
   * `<link rel="alternate">`, resolved (see `resolveFeedHref`): a path when the
   * feed is the site's own, an absolute URL when it lives elsewhere. null when
   * the page advertises no feed, which is the common case and the whole reason
   * the managed feed exists.
   */
  feedHref: string | null;
  ogImage: string | null;
  ogType: string | null;
  jsonldTypes: string[];
  noindex: boolean;
  lastmod: string | null;
  error: string | null;
  /**
   * The page's readable body text as a PLAIN FETCH delivers it — no JavaScript
   * executed, because that is exactly what GPTBot/ClaudeBot see. Whitespace-
   * collapsed and capped at MAX_SNAPSHOT_TEXT chars; null when the page carries
   * no readable text at all (a JS shell), which is itself the signal.
   */
  text: string | null;
  /** Words in the FULL collapsed text, counted BEFORE the cap — so a long page's count is honest. */
  wordCount: number;
  /**
   * Article JSON-LD's own dates and byline (see `articleMeta`). Normalized ISO
   * or null — never a passed-through string we could not parse as a date, and
   * null on every page that declares no Article node.
   */
  datePublished: string | null;
  dateModified: string | null;
  author: string | null;
};

/**
 * How much body text we keep per page. Big enough that the fact-extraction and
 * JS-shell senses downstream have real material (roughly 600-700 words — an
 * article's lede and first sections, where a page's verifiable claims live),
 * small enough that a 2000-page crawl's snapshot write stays a few MB rather
 * than hundreds. The cap is on STORAGE only: word_count is computed from the
 * whole page first, so "this page is thin" is never an artifact of the cap.
 */
export const MAX_SNAPSHOT_TEXT = 4000;

/**
 * Elements whose text content is not readable page copy. `script`/`style` are
 * raw-text elements (their content is code); `noscript` and `template` are
 * inert as delivered; `svg` and `iframe` carry their own document-ish content
 * (an inline-SVG <title> is a tooltip, not prose). Each is removed with its
 * content, up to its own close tag.
 */
const NON_TEXT_NAMES = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe']);
/**
 * Of those, the ones that CANNOT nest: their content is raw text to the parser,
 * so the first close tag ends them however many opens appear inside (a JS string
 * holding `<script>` opens nothing). The rest (`template`, `svg`, `iframe`) are
 * ordinary parsed elements and DO nest, so they need depth counting — without
 * it, `<svg><svg></svg>LEAK</svg>` ends at the inner close and leaks.
 */
const RAW_TEXT_NAMES = new Set(['script', 'style', 'noscript']);

/**
 * A tag, quote-aware: `<a title="a > b">` is ONE tag, because `>` inside a
 * quoted attribute value does not close it (nor does it for a browser). The
 * leading [a-z!/?] class is what keeps prose safe — in "5 < 10 and 20 > 3" the
 * `<` is followed by a space, so it is text, and a naive /<[^>]*>/ would eat
 * the middle of the sentence.
 */
const TAG = /<[a-z!/?][^>"']*(?:(?:"[^"]*"|'[^']*')[^>"']*)*>/gi;
/** Fallback for a tag with an unbalanced quote (`<a href="x>`), which TAG cannot close. */
const TAG_LOOSE = /<[a-z!/?][^>]*>/gi;
/** A final tag left hanging at EOF (`<div class="x`), which no `>` terminates. */
const TAG_UNTERMINATED = /<[a-z!/?][^>]*$/i;
/**
 * One token stream over the document: quote-aware first, loose only where a tag
 * carries an unbalanced quote. Scanning WHOLE TAGS is what keeps a `<script>`
 * written inside another tag's attribute value (`<p data-x="<script>">`) from
 * being read as an element — the `<p …>` token consumes it, so the scanner
 * never stands at that `<`.
 */
const ANY_TAG = `${TAG.source}|${TAG_LOOSE.source}`;

/**
 * The index just past the close tag of the element `name` opened before `from`,
 * or -1 when it never closes. Nesting is counted only for elements that can
 * nest (see RAW_TEXT_NAMES).
 */
function findElementEnd(html: string, name: string, from: number): number {
  // Raw text: the content is NOT markup, so the first close tag ends it and
  // nothing inside can be read as a tag — `if (a<b) { s = "</script>" }` must
  // not be tokenised, or the quote in the JS swallows the real close tag.
  if (RAW_TEXT_NAMES.has(name)) {
    const close = new RegExp(`</${name}(?=[\\s/>])[^>]*>`, 'gi');
    close.lastIndex = from;
    return close.exec(html) ? close.lastIndex : -1;
  }
  const token = new RegExp(ANY_TAG, 'gi');
  token.lastIndex = from;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = token.exec(html))) {
    const tag = m[0];
    if (tagName(tag) !== name) continue;
    if (tag[1] === '/') {
      depth--;
      if (depth <= 0) return token.lastIndex;
    } else if (!tag.endsWith('/>')) {
      depth++;
    }
  }
  return -1;
}

/** The lower-cased element name of a whole tag token, or null when it has none. */
function tagName(tag: string): string | null {
  return /^<\/?([a-z][a-z0-9]*)/i.exec(tag)?.[1].toLowerCase() ?? null;
}

/**
 * Remove the elements whose text is not page copy, content and all.
 *
 * An UNCLOSED one owns everything to EOF — that is the parser's rule for a
 * raw-text element, and the reason this pass may only run on markup that is
 * already de-commented: a `<script>` inside a comment or an attribute is not an
 * element, and treating one as the start of an unclosed script would delete the
 * rest of the page and record a real page as a JS shell.
 */
function stripNonTextElements(html: string): string {
  const scan = new RegExp(ANY_TAG, 'gi');
  let out = '';
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = scan.exec(html))) {
    const name = tagName(m[0]);
    // A SELF-closing `<svg/>` is complete and owns nothing that follows.
    if (!name || m[0][1] === '/' || !NON_TEXT_NAMES.has(name) || m[0].endsWith('/>')) continue;
    out += `${html.slice(cursor, m.index)} `;
    const end = findElementEnd(html, name, scan.lastIndex);
    if (end < 0) return out;
    cursor = end;
    scan.lastIndex = end;
  }
  return out + html.slice(cursor);
}

const NAMED_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  amp: '&', // resolved in the same single pass as the rest — never re-scanned, so "&amp;lt;" stays "&lt;"
};

/** Decode the entity forms that appear in body copy, in ONE pass (no double-decoding). */
function decodeTextEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref.startsWith('#')) {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
  });
}

/**
 * The readable text of a delivered HTML document, and its honest word count.
 *
 * Deliberately a PURE STRING PASS over the already-buffered HTML rather than an
 * HTMLRewriter text handler, because measurement (workerd, wrangler dev) says a
 * text handler cannot do this job: a `text` handler on `body` receives the
 * contents of <script>/<style>/<noscript>/<template>/<svg> too, and calling
 * `el.remove()` on those elements does NOT suppress it — removal edits the
 * OUTPUT stream while the handlers still see every token. Only handler
 * bookkeeping (a skip counter on onEndTag) excludes them, and that variant
 * still yields no element boundaries, so "<p>Hello</p><p>World</p>" collapses
 * to "HelloWorld" and every word count on the site is wrong. The string pass
 * excludes by construction and puts a boundary at every tag — and, unlike an
 * HTMLRewriter path, it is directly testable in this repo's node test runner.
 *
 * Memory: operates on the HTML the crawler already buffers to drain the
 * rewriter, so it adds no page-size tolerance beyond today's.
 *
 * Exported for tests.
 */
export function extractBodyText(html: string): { text: string | null; wordCount: number } {
  // Comments FIRST, as shared/md-extract does in the cloud: a `<script>` written
  // inside a comment is not a script, and stripping elements before comments
  // lets one commented-out open tag delete the whole page. An UNTERMINATED
  // comment is left to the tag pass below (same as md-extract) — it is one tag's
  // worth of noise, not a reason to drop the document.
  let s = html.replace(/<!--[\s\S]*?-->/g, ' ');
  s = stripNonTextElements(s);
  // <head> is metadata, not copy (title/description are snapshotted separately).
  // If it never closes, fall back to cutting everything before <body>.
  if (/<head\b/i.test(s)) {
    const closed = s.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/i, ' ');
    s = closed !== s ? closed : s.replace(/[\s\S]*?<body\b[^>]*>/i, ' ');
  }
  // Every remaining tag becomes a word boundary — including <body> itself, so
  // stray copy rendered before it (browsers hoist it into the body) still counts.
  s = s.replace(TAG, ' ').replace(TAG_LOOSE, ' ').replace(TAG_UNTERMINATED, ' ');
  const collapsed = decodeTextEntities(s).replace(/\s+/g, ' ').trim();
  if (!collapsed) return { text: null, wordCount: 0 };

  // Counted on the FULL text, before the cap. A token needs a letter or a digit
  // to be a word: bare punctuation left behind by tag removal ("Hello , world .")
  // would otherwise inflate every count, and word_count is what the thin-page
  // and JS-shell senses downstream read.
  const wordCount = collapsed.split(' ').filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  if (collapsed.length <= MAX_SNAPSHOT_TEXT) return { text: collapsed, wordCount };
  // Trim to a word boundary so the stored text never ends mid-word.
  const cut = collapsed.slice(0, MAX_SNAPSHOT_TEXT);
  const lastSpace = cut.lastIndexOf(' ');
  return { text: (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd(), wordCount };
}

type SitemapEntry = { loc: string; lastmod: string | null };
export type ParsedSitemap = { entries: SitemapEntry[]; sitemaps: string[] };

/**
 * Parse ONE sitemap document. A <urlset> yields page entries; a <sitemapindex>
 * yields child sitemap locations (the caller fetches those one level deep).
 * Same-origin only. Exported for tests.
 */
export function parseSitemap(xml: string, origin: string): ParsedSitemap {
  const entries: SitemapEntry[] = [];
  for (const block of xml.match(/<url>[\s\S]*?<\/url>/g) ?? []) {
    const loc = block.match(/<loc>\s*([^<]+?)\s*<\/loc>/)?.[1];
    if (!loc || !sameOrigin(loc, origin)) continue;
    entries.push({ loc, lastmod: block.match(/<lastmod>\s*([^<]+?)\s*<\/lastmod>/)?.[1] ?? null });
  }
  const sitemaps: string[] = [];
  for (const block of xml.match(/<sitemap>[\s\S]*?<\/sitemap>/g) ?? []) {
    const loc = block.match(/<loc>\s*([^<]+?)\s*<\/loc>/)?.[1];
    if (loc && sameOrigin(loc, origin)) sitemaps.push(loc);
  }
  return { entries, sitemaps };
}

/**
 * True origin comparison, not a string prefix — a prefix check admits
 * userinfo tricks (https://good.com@evil.net/) and lookalike hosts
 * (https://good.com.evil.net/). Unparseable locs are rejected.
 */
function sameOrigin(loc: string, origin: string): boolean {
  try {
    return new URL(loc).origin === new URL(origin).origin;
  } catch {
    return false;
  }
}

/** Dedupe entries by loc (first occurrence wins) and cap the total. Exported for tests. */
export function dedupeAndCap(entries: SitemapEntry[], max: number): { entries: SitemapEntry[]; truncated: boolean } {
  const seen = new Set<string>();
  const out: SitemapEntry[] = [];
  for (const e of entries) {
    if (seen.has(e.loc)) continue;
    seen.add(e.loc);
    out.push(e);
  }
  const truncated = out.length > max;
  return { entries: truncated ? out.slice(0, max) : out, truncated };
}

// --- Article JSON-LD: dates and byline ---------------------------------------
/**
 * WHY THIS IS A REAL PARSE AND `jsonldTypes` IS NOT. The @type scrape below is
 * a regex because it only ever needs the SET of type names, and even a broken
 * block still yields its own. Dates and a byline are different: they are values
 * we publish (the managed feed prints them), so they have to come out of the
 * node they actually belong to — not from whichever `"datePublished"` appears
 * first in the document, which on a listing page belongs to some other article.
 *
 * Defensive by construction, because the input is a stranger's page: a block
 * that is not JSON, a top-level array, an `@graph` of twenty nodes, several
 * script blocks, entity-escaped JSON, an `@type` that is itself an array. Every
 * one exists on real sites and none may throw — a malformed block is skipped,
 * because the page's OTHER block may be the one holding the article.
 */
// Lowercase, because `@type` casing is a CMS's business. Exported so feed.ts
// selects feed items by exactly the family that made these dates worth storing.
export const ARTICLE_TYPES = new Set([
  'article', 'blogposting', 'newsarticle', 'techarticle', 'scholarlyarticle',
  'report', 'advertisercontentarticle', 'socialmediaposting', 'liveblogposting',
]);
// Caps. MAX_JSONLD_HTML bounds the scan (a huge page must not become a huge
// regex walk), MAX_LD_NODES the @graph fan-out, MAX_LD_DEPTH the recursion —
// LD can self-nest, and an author node can point at itself.
const MAX_JSONLD_HTML = 2_000_000;
const MAX_LD_NODES = 200;
const MAX_LD_DEPTH = 5;

/** Every JSON-LD object in the document, flattened. */
function jsonLdNodes(html: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const blocks = String(html ?? '')
    .slice(0, MAX_JSONLD_HTML)
    .matchAll(/<script\b[^>]*\btype\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi);
  for (const block of blocks) {
    let parsed: unknown;
    try {
      // A JSON-LD block is character data: `&amp;` inside it is literal, but
      // some CMSs escape it anyway. Raw first — decoding a valid block could
      // corrupt a legitimate `&` inside a URL.
      try { parsed = JSON.parse(block[1]); } catch { parsed = JSON.parse(decodeEntities(block[1])); }
    } catch { continue; }
    pushLdNode(parsed, out, 0);
    if (out.length >= MAX_LD_NODES) break; // a page with 200 LD nodes has told us enough
  }
  return out;
}

/** Walk arrays and `@graph` into a flat node list. */
function pushLdNode(value: unknown, out: Record<string, unknown>[], depth: number): void {
  if (depth > MAX_LD_DEPTH || out.length >= MAX_LD_NODES) return;
  if (Array.isArray(value)) {
    for (const v of value) pushLdNode(v, out, depth + 1);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const node = value as Record<string, unknown>;
  out.push(node);
  if ('@graph' in node) pushLdNode(node['@graph'], out, depth + 1);
}

/** `@type` as a lowercase list — it is legally a string OR an array. */
function ldTypes(node: Record<string, unknown>): string[] {
  const t = node['@type'] ?? node.type;
  return (Array.isArray(t) ? t : [t]).filter((x): x is string => typeof x === 'string').map((x) => x.toLowerCase());
}

/**
 * A declared date as normalized ISO, or null. Anything that isn't a W3C
 * datetime — "yesterday", "0000-00-00", a CMS placeholder — is DROPPED, not
 * passed through: a null downstream is an entry we omit, a garbage string is an
 * entry we publish a lie in. Length-capped so a megabyte string never reaches
 * `Date`.
 *
 * W3C_DATE GATES FIRST, and that is the whole point (fresh-eyes audit,
 * 2026-08-12). A bare `Date.parse` is happy to invent an answer: "2024" and
 * "March 5, 2020" both parse, and this stored the invention as a confident ISO
 * instant — which then sailed straight past feed.ts's `atomDate`, whose own
 * W3C_DATE gate exists precisely to stop that, because by then the value LOOKED
 * like a real timestamp. Same grammar, applied at the point of capture.
 */
function normalizeLdDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > 100) return null;
  if (!W3C_DATE.test(raw)) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/** The first author NAME an `author` value yields: a string, a node with `.name`, or an array of either. */
function ldAuthorName(value: unknown, depth = 0): string | null {
  if (depth > MAX_LD_DEPTH) return null;
  if (typeof value === 'string') return value.trim().slice(0, 200) || null;
  if (Array.isArray(value)) {
    for (const v of value) {
      const name = ldAuthorName(v, depth + 1);
      if (name) return name;
    }
    return null;
  }
  if (value && typeof value === 'object') return ldAuthorName((value as Record<string, unknown>).name, depth + 1);
  return null;
}

/** Article JSON-LD's own dates and byline. All three are null when the page declares none. */
export type ArticleMeta = { datePublished: string | null; dateModified: string | null; author: string | null };

/**
 * FIRST Article-typed node wins. A page carrying several (its article plus a
 * "related posts" list) has exactly one subject, and document order is the only
 * signal for which — the page's own article is emitted before its recirculation
 * markup on every CMS we have seen. Non-Article pages give all nulls.
 */
export function articleMeta(html: string): ArticleMeta {
  for (const node of jsonLdNodes(html)) {
    if (!ldTypes(node).some((t) => ARTICLE_TYPES.has(t))) continue;
    return {
      datePublished: normalizeLdDate(node.datePublished),
      dateModified: normalizeLdDate(node.dateModified),
      author: ldAuthorName(node.author),
    };
  }
  return { datePublished: null, dateModified: null, author: null };
}

/**
 * The `type` values that make a `<link rel="alternate">` a FEED advertisement.
 *
 * The same four the origin-wins sniff treats as an authoritative content type
 * (feed.ts's FEED_CONTENT_TYPE), because both questions are the same question:
 * "is the thing at the other end of this a feed?". `rel="alternate"` alone
 * answers nothing — the web's most common alternate link by a mile is an
 * hreflang translation, and a stylesheet or an mdtwin can wear the same rel —
 * so the TYPE is the whole signal, and a link without one advertises no feed.
 */
const FEED_LINK_TYPES = new Set([
  'application/atom+xml',
  'application/rss+xml',
  'application/rdf+xml',
  'application/feed+json',
]);

/**
 * A feed-typed alternate link's href, RESOLVED, or null when this link doesn't
 * advertise a feed.
 *
 * Stored resolved rather than raw — the one place this deliberately parts from
 * `canonical`, which we keep verbatim precisely because the raw string IS the
 * finding (a canonical's exact spelling is what the rules judge). Nobody wants
 * to judge a feed link's spelling; every consumer wants to know WHERE the feed
 * is, and "../feed" answers that only in the company of the page it was found
 * on — which the database row no longer carries. So:
 *
 *  - SAME-ORIGIN → a path (with query, if any). It is the site's own feed, and
 *    a path is what every caller here already speaks: comparable against
 *    '/feed.xml', usable as an override path, stable across http/https and
 *    apex/www spellings of the same site.
 *  - CROSS-ORIGIN → the absolute URL, kept whole. A Substack or Feedburner feed
 *    is a real answer to "does this site publish a feed", and flattening it to
 *    a path would claim the site serves it — a lie that would make the managed
 *    feed hand back to a file that isn't there.
 *
 * The href is entity-decoded first. HTMLRewriter hands back the attribute as
 * written, so a perfectly ordinary `?utm_source=a&amp;b=c` would otherwise
 * resolve into a query with a literal "&amp;" parameter in it.
 *
 * ⚠ THIS IS NOT AN ORIGIN-WINS SIGNAL, AND MUST NEVER BE USED AS ONE. A page
 * fetch here deliberately carries NO bypass header — the snapshot's whole job
 * is to record what a crawler actually receives, injections included — so on a
 * site where the managed feed is already live, the alternate link the proxy
 * injects is OUR OWN, and this column will faithfully report `/feed.xml`. A
 * hand-back that read that as "the site grew its own feed" would delete a
 * working feed on its next pass. The authority on origin-wins is, and stays,
 * `feedProposalBlockedReason`, which asks the ORIGIN with the bypass header.
 * What this column is good for is the opposite question — "does this site
 * advertise a feed we are NOT serving?" — i.e. discovery, findings, and telling
 * a site with an /rss.xml apart from one with nothing.
 */
export function resolveFeedHref(type: string | null, href: string | null, pageUrl: string): string | null {
  // Parameters may carry the media type's own parameters (`; charset=utf-8`),
  // exactly as a Content-Type header does.
  const media = (type ?? '').split(';')[0].trim().toLowerCase();
  if (!FEED_LINK_TYPES.has(media)) return null;
  const raw = decodeEntities(href ?? '').trim();
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw, pageUrl);
  } catch {
    return null; // an unparseable href advertises nothing
  }
  // A javascript:/data:/mailto: alternate is not a feed location.
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.hash = '';
  return u.origin === new URL(pageUrl).origin ? `${u.pathname}${u.search}` : u.toString();
}

/**
 * One fetched page: the snapshot, plus (when `collectLinks`) the same-origin
 * followable links found on it and the Location of a redirect. The link fields
 * are empty in sitemap mode — discovery there is the sitemap's job.
 */
type FetchedPage = { snap: PageSnapshot; links: string[]; location: string | null };

async function fetchPage(entry: SitemapEntry, collectLinks = false): Promise<FetchedPage> {
  const path = new URL(entry.loc).pathname;
  const snap: PageSnapshot = {
    path,
    status: 0,
    title: null,
    description: null,
    canonical: null,
    feedHref: null,
    ogImage: null,
    ogType: null,
    jsonldTypes: [],
    noindex: false,
    lastmod: entry.lastmod,
    error: null,
    text: null,
    wordCount: 0,
    datePublished: null,
    dateModified: null,
    author: null,
  };

  const links: string[] = [];
  let location: string | null = null;

  try {
    const res = await fetch(entry.loc, {
      headers: { 'user-agent': USER_AGENT, accept: 'text/html' },
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      redirect: 'manual', // a sitemap URL that redirects is itself a finding
    });
    snap.status = res.status;
    if (collectLinks && res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (loc) location = normalizeLink(loc, entry.loc, entry.loc);
    }

    if ((res.headers.get('content-type') || '').includes('text/html') && res.body) {
      // Buffer the delivered HTML once, then feed it to BOTH readers: the
      // rewriter (head metadata) and the text extractor. This is not a new
      // memory tolerance — draining `rewriter.transform(res)` to an ArrayBuffer,
      // which is what the head parse already did, buffers the whole document too.
      const html = await res.text();
      let title = '';
      let jsonldRaw = '';
      // A page-level `nofollow` (meta robots) retracts every link on the page.
      // It can appear after links in source order, so links are collected into
      // a scratch list and only promoted once the whole document has streamed.
      let pageNofollow = false;
      const scratchLinks: string[] = [];
      const rewriter = new HTMLRewriter()
        // `head > title` (child combinator) so an inline-SVG <title> in the body
        // can't corrupt the page title — only the real document title matches.
        .on('head > title', {
          text(t) {
            title += t.text;
          },
        })
        .on('meta[name="description"]', {
          element(el) {
            snap.description = el.getAttribute('content');
          },
        })
        .on('link[rel="canonical"]', {
          element(el) {
            snap.canonical = el.getAttribute('href');
          },
        })
        // FIRST feed-typed alternate wins, in document order — HTMLRewriter
        // streams, so "first handler call" IS document order. A page that
        // advertises both an Atom and an RSS copy of the same feed is
        // advertising ONE feed twice, and the head's own order is the site's
        // own preference; a second link never overwrites the first.
        .on('link[rel="alternate"]', {
          element(el) {
            if (snap.feedHref !== null) return;
            snap.feedHref = resolveFeedHref(el.getAttribute('type'), el.getAttribute('href'), entry.loc);
          },
        })
        .on('meta[property="og:image"]', {
          element(el) {
            snap.ogImage = el.getAttribute('content');
          },
        })
        .on('meta[property="og:type"]', {
          element(el) {
            snap.ogType = el.getAttribute('content');
          },
        })
        .on('meta[name="robots"]', {
          element(el) {
            const content = el.getAttribute('content') || '';
            if (/noindex/i.test(content)) snap.noindex = true;
            if (/nofollow|\bnone\b/i.test(content)) pageNofollow = true;
          },
        })
        .on('script[type="application/ld+json"]', {
          text(t) {
            jsonldRaw += t.text;
          },
        });
      if (collectLinks) {
        rewriter.on('a[href]', {
          element(el) {
            if (scratchLinks.length >= MAX_LINKS_PER_PAGE) return;
            if (/\bnofollow\b/i.test(el.getAttribute('rel') || '')) return;
            const href = el.getAttribute('href');
            if (href) scratchLinks.push(href);
          },
        });
      }
      // Drain the transformed stream so the handlers above actually run.
      await rewriter
        .transform(new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }))
        .arrayBuffer();
      snap.title = title.trim() || null;
      const body = extractBodyText(html);
      snap.text = body.text;
      snap.wordCount = body.wordCount;
      snap.jsonldTypes = [...new Set([...jsonldRaw.matchAll(/"@type"\s*:\s*"([^"]+)"/g)].map((m) => m[1]))];
      // Dates and byline come from a real parse of the SAME buffered HTML.
      const meta = articleMeta(html);
      snap.datePublished = meta.datePublished;
      snap.dateModified = meta.dateModified;
      snap.author = meta.author;
      if (collectLinks && !pageNofollow) {
        for (const href of scratchLinks) {
          const url = normalizeLink(href, entry.loc, entry.loc);
          if (url) links.push(url);
        }
      }
    } else {
      // Non-HTML or empty body (e.g. a redirect) — status alone is the signal.
      await res.body?.cancel();
    }
  } catch (err) {
    snap.error = err instanceof Error ? err.message : String(err);
  }
  return { snap, links, location };
}

/**
 * Bounded same-origin breadth-first crawl from `/`, used when the sitemap is
 * unusable. Bounds, all of them hard:
 *   - same origin only (true origin comparison, not a prefix test),
 *   - robots.txt Disallow honoured for our own agent token, then `*`,
 *   - rel="nofollow" links and meta-robots nofollow pages contribute no links,
 *   - at most MAX_CRAWL_DEPTH levels below the homepage,
 *   - at most `cap` pages fetched AND at most `cap` URLs ever enqueued,
 *   - at most MAX_LINKS_PER_PAGE links taken from any single page,
 *   - non-HTML skipped by extension before the fetch and by content-type after.
 * A same-origin redirect is followed by enqueueing its target rather than
 * snapshotting the hop, so the fallback does not manufacture redirect findings
 * out of link-following (in sitemap mode a redirect IS the finding, and there
 * this function is not involved).
 */
async function homepageCrawl(origin: string, cap: number): Promise<PageSnapshot[]> {
  let robots: RobotsRules = { allow: [], disallow: [] };
  try {
    const res = await fetch(`${origin}/robots.txt`, {
      headers: { 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
    if (res.ok) robots = parseRobotsRules(await res.text(), 'seo-agent');
    else await res.body?.cancel();
  } catch {
    // No robots.txt (or unreachable) — nothing to honour, crawl the bounds below.
  }

  const root = `${origin}/`;
  const seen = new Set<string>([root]);
  const snapshots: PageSnapshot[] = [];
  let frontier = [root];

  const admit = (url: string): boolean => {
    if (seen.size >= cap) return false; // the frontier can never outgrow the cap
    if (seen.has(url)) return false;
    if (!robotsAllows(new URL(url).pathname, robots)) return false;
    seen.add(url);
    return true;
  };

  for (let depth = 0; depth <= MAX_CRAWL_DEPTH && frontier.length > 0 && snapshots.length < cap; depth++) {
    const queue = [...frontier];
    const next: string[] = [];
    await Promise.all(
      Array.from({ length: FETCH_CONCURRENCY }, async () => {
        for (let url = queue.shift(); url; url = queue.shift()) {
          if (snapshots.length >= cap) return;
          const { snap, links, location } = await fetchPage({ loc: url, lastmod: null }, true);
          // Followed redirect: enqueue the target, don't snapshot the hop.
          if (location && snap.status >= 300 && snap.status < 400) {
            if (admit(location)) next.push(location);
            continue;
          }
          snapshots.push(snap);
          for (const link of links) if (admit(link)) next.push(link);
        }
      })
    );
    frontier = next;
  }

  console.log(JSON.stringify({ evt: 'homepage_crawl_done', pages: snapshots.length, depth: MAX_CRAWL_DEPTH, cap }));
  return snapshots;
}

export async function runCrawl(
  deps: Pick<AgentDeps, 'db' | 'config'>,
  runId: number
): Promise<{ runId: number; snapshots: PageSnapshot[]; discovery: Discovery }> {
  const origin = new URL(deps.config.siteUrl).origin;
  // config.pageCap is already clamped to [1, MAX_TOTAL_ENTRIES] at resolve time.
  const cap = Math.min(deps.config.pageCap, MAX_TOTAL_ENTRIES);

  // --- Discovery: the sitemap, or the homepage when the sitemap can't serve --
  let rawEntries: SitemapEntry[] = [];
  // Non-null once the sitemap has failed us, in the words a host can show.
  let fallbackReason: string | null = null;
  try {
    const sitemapRes = await fetch(`${origin}/sitemap.xml`, {
      headers: SITEMAP_FETCH_HEADERS,
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
    if (!sitemapRes.ok) {
      await sitemapRes.body?.cancel();
      fallbackReason = `no sitemap at /sitemap.xml (HTTP ${sitemapRes.status})`;
    } else {
      const root = parseSitemap(await sitemapRes.text(), origin);
      rawEntries = root.entries;
      // <sitemapindex>: fetch one level of same-origin child sitemaps and merge.
      if (rawEntries.length === 0 && root.sitemaps.length > 0) {
        const children = root.sitemaps.slice(0, MAX_CHILD_SITEMAPS);
        const nested = await Promise.all(
          children.map(async (loc) => {
            try {
              const r = await fetch(loc, { headers: SITEMAP_FETCH_HEADERS, signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
              if (!r.ok) return [] as SitemapEntry[];
              return parseSitemap(await r.text(), origin).entries;
            } catch {
              return [] as SitemapEntry[];
            }
          })
        );
        rawEntries = nested.flat();
      }
      if (rawEntries.length === 0) fallbackReason = 'the sitemap at /sitemap.xml lists no usable URLs';
    }
  } catch (err) {
    fallbackReason = `the sitemap at /sitemap.xml could not be fetched (${err instanceof Error ? err.message : String(err)})`;
  }

  let snapshots: PageSnapshot[];
  if (fallbackReason === null) {
    const { entries, truncated } = dedupeAndCap(rawEntries, cap);
    if (truncated) console.log(JSON.stringify({ evt: 'sitemap_truncated', kept: entries.length, cap }));
    const queue = [...entries];
    snapshots = [];
    const workers = Array.from({ length: FETCH_CONCURRENCY }, async () => {
      for (let e = queue.shift(); e; e = queue.shift()) {
        snapshots.push((await fetchPage(e)).snap);
      }
    });
    await Promise.all(workers);
  } else {
    console.log(JSON.stringify({ evt: 'sitemap_fallback', reason: fallbackReason }));
    snapshots = await homepageCrawl(origin, cap);
    // Both discovery routes came up empty: there is genuinely nothing to audit,
    // and a run that recorded zero pages as a success would erase every finding
    // the site has (the rules auto-resolve what the crawl no longer sees). A
    // crawl that only ever saw errors counts as empty — one 404 snapshot is not
    // a page list, and treating it as one would resolve the whole backlog.
    if (!snapshots.some((s) => s.status >= 200 && s.status < 300)) {
      throw new Error(`${fallbackReason}, and no pages were reachable by crawling from the homepage`);
    }
  }
  const discovery: Discovery = {
    mode: fallbackReason === null ? 'sitemap' : 'homepage_crawl',
    reason: fallbackReason,
    pages: snapshots.length,
  };

  const fetchedAt = new Date().toISOString();
  const insert = deps.db.prepare(
    `INSERT INTO page_snapshots
     (run_id, path, status, title, description, canonical, og_image, og_type, jsonld_types, noindex, lastmod, error, fetched_at, text, word_count, date_published, date_modified, author, feed_href)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  // Chunk the batch — one DB.batch per SNAPSHOT_BATCH_SIZE statements (repo
  // convention; a single unbounded batch can exceed D1's per-batch limit).
  for (let i = 0; i < snapshots.length; i += SNAPSHOT_BATCH_SIZE) {
    await deps.db.batch(
      snapshots.slice(i, i + SNAPSHOT_BATCH_SIZE).map((s) =>
        insert.bind(
          runId,
          s.path,
          s.status,
          s.title,
          s.description,
          s.canonical,
          s.ogImage,
          s.ogType,
          s.jsonldTypes.join(',') || null,
          s.noindex ? 1 : 0,
          s.lastmod,
          s.error,
          fetchedAt,
          s.text,
          s.wordCount,
          s.datePublished,
          s.dateModified,
          s.author,
          s.feedHref
        )
      )
    );
  }
  await deps.db.prepare('UPDATE crawl_runs SET finished_at = ?, url_count = ?, ok = 1 WHERE id = ?')
    .bind(new Date().toISOString(), snapshots.length, runId)
    .run();

  console.log(JSON.stringify({ evt: 'crawl_complete', runId, urls: snapshots.length, discovery: discovery.mode }));
  return { runId, snapshots, discovery };
}

/**
 * Retention: drop page_snapshots belonging to crawl runs older than 90 days.
 * Rules only ever read the current run and the single previous ok run, so older
 * snapshots have no reader. The crawl_runs rows themselves are tiny and kept.
 */
export async function prunePageSnapshots(deps: Pick<AgentDeps, 'db'>): Promise<void> {
  const cutoff = new Date(Date.now() - SNAPSHOT_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await deps.db.prepare('DELETE FROM page_snapshots WHERE run_id IN (SELECT id FROM crawl_runs WHERE started_at < ?)')
    .bind(cutoff)
    .run();
}
