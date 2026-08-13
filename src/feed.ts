/**
 * /feed.xml generation — an Atom feed for a site whose articles have none.
 *
 * The sibling of sitemap.ts, and it keeps the same three rules. A feed is the
 * oldest machine-readable "what is new here" surface on the web, and answer
 * engines, readers and aggregators all still read one; a content site without
 * one is publishing into a room with no door. This module turns the crawl the
 * agent already did into that door, published through the ordinary review lane
 * — a proposal on the `feed_xml` field, approved by a human, applied to KV as a
 * resource override (RESOURCE_FIELDS in overrides.ts) and revertable from the
 * same journal as any other change. Nothing here writes to KV directly.
 *
 * THREE RULES THIS FILE EXISTS TO KEEP:
 *
 * 1. ORIGIN WINS. A site that already serves a real feed at /feed.xml keeps it;
 *    see `feedProposalBlockedReason`, which asks the ORIGIN rather than trusting
 *    a crawl artifact, with the bypass header so it can never mistake our own
 *    published feed for the site's.
 * 2. NOTHING INVENTED. Every entry is an article page the last successful crawl
 *    fetched with a 200 and that isn't noindexed.
 * 3. NO INVENTED DATES. Atom makes `<updated>` mandatory on every entry, which
 *    is exactly the pressure that makes most generators stamp today's date on
 *    everything — a feed that claims the whole archive changed this morning.
 *    We use the page's own declared dates (datePublished, else dateModified,
 *    else an observed sitemap lastmod) and OMIT an entry that has none. A
 *    shorter honest feed beats a complete lying one; the missing entry is a
 *    reason to add dates to the page, and the Resources UI should say so.
 */

import { createProposal, ApiError } from './actions.js';
import { originReadOrigin } from './config.js';
import { fixedResourceSpec, readResource, RESOURCE_MAX_CHARS } from './overrides.js';
import { ARTICLE_TYPES } from './crawl.js';
import { oneLine } from './llmstxt.js';
import { articleSection, decodeEntities } from './rules.js';
import { BYPASS_HEADER, BYPASS_RESOURCE } from './robotstxt.js';
import { publishablePath, xmlEscape, W3C_DATE } from './sitemap.js';
import { VERSION } from './version.js';
import type { SiteConfig } from './config.js';
import type { AgentDeps } from './deps.js';

/** The page fields buildAtomFeed needs — a subset of a page_snapshots row. */
export type FeedPage = {
  path: string;
  title: string | null;
  description: string | null;
  /** SQLite stores this as 0/1; a boolean works too. */
  noindex: number | boolean | null;
  status: number;
  error?: string | null;
  /** As stored (comma-separated TEXT) or as the crawl's own array — both accepted. */
  jsonldTypes?: string[] | string | null;
  /** Article JSON-LD's own values; null means "the page declared none". */
  datePublished?: string | null;
  dateModified?: string | null;
  author?: string | null;
  /** An OBSERVED sitemap lastmod — the last resort of the date chain. */
  lastmod?: string | null;
};

/** The config fields the generator reads. */
export type FeedConfig = Pick<SiteConfig, 'siteUrl' | 'siteName' | 'articlePathPrefix'>;

/**
 * Hard entry bound. A feed is a "what's new" surface, not an archive: every
 * reader that fetches this pays for the whole document on every poll, and no
 * consumer has ever needed the 500th newest post. 50 is the conventional
 * ceiling, and it keeps the body far inside RESOURCE_MAX_CHARS.
 */
export const FEED_MAX_ENTRIES = 50;

// Per-entry text bounds, same reasoning as llms.txt: snapshot title/description
// are whatever the page delivered — unbounded, and a page CAN ship a
// multi-kilobyte description. Generous vs. the SEO rules' own 60/160 bounds, so
// normal copy is never touched.
const MAX_TITLE_CHARS = 200;
const MAX_SUMMARY_CHARS = 500;
const MAX_AUTHOR_CHARS = 200;

/**
 * Text on its way into an XML element: entities decoded ONCE, then escaped
 * ONCE. The surrogate scrub is the one thing an XML target needs that markdown
 * did not: `oneLine`'s character clip can land in the middle of a surrogate
 * pair (an emoji in a title at exactly the wrong offset), and a LONE surrogate
 * is not a legal XML character — it makes the whole document unparseable, for
 * every reader, over one clipped emoji.
 */
const xmlText = (s: string, max: number): string =>
  xmlEscape(oneLine(decodeEntities(s), max).replace(/[\ud800-\udfff]/g, (c, i, str) => {
    const hi = c.charCodeAt(0) < 0xdc00;
    const mate = hi ? str.charCodeAt(i + 1) : str.charCodeAt(i - 1);
    const paired = hi ? mate >= 0xdc00 && mate <= 0xdfff : mate >= 0xd800 && mate <= 0xdbff;
    return paired ? c : '';
  }));

/**
 * A date we are willing to print in an Atom feed, as RFC 3339, or null.
 *
 * Atom requires a full date-time; a sitemap `lastmod` is legally a bare date,
 * and the crawl's own JSON-LD dates are already normalized ISO. Parsing to an
 * instant and re-emitting is what makes those comparable AND printable: every
 * date in the document is UTC, so ordering never depends on which timezone the
 * publisher wrote. `W3C_DATE` gates first — the same shape check the sitemap
 * applies to a stranger's lastmod — so "last tuesday" can never reach `Date`,
 * whose parser is happy to invent an answer for a string like "2026".
 */
function atomDate(value: string | null | undefined): { iso: string; ms: number } | null {
  const raw = (value ?? '').trim();
  if (!raw || !W3C_DATE.test(raw)) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return { iso: new Date(ms).toISOString(), ms };
}

/** `jsonld_types` however it arrived, as a lowercase list. */
const typeList = (types: FeedPage['jsonldTypes']): string[] =>
  (Array.isArray(types) ? types : String(types ?? '').split(','))
    .map((t) => String(t).trim().toLowerCase())
    .filter(Boolean);

/**
 * Build the /feed.xml body. Pure — feed it page rows and a site profile.
 *
 * THE ITEM CONTRACT, in one place because three phases depend on it agreeing:
 * a 200, not noindexed, no error, article-shaped (its JSON-LD declares an
 * ARTICLE_TYPES member, OR rules.ts's `articleSection` predicate admits it —
 * the operator's prefix as a plain startsWith, an inferred one narrowed to
 * pages shaped like the ones that taught us the section), and carrying
 * at least one trustworthy date. Newest first, capped at FEED_MAX_ENTRIES.
 */
export function buildAtomFeed(pages: FeedPage[], config: FeedConfig): string {
  // Trailing slashes on SITE_URL are common and would yield "https://x.com//p".
  const base = config.siteUrl.replace(/\/+$/, '');
  const usable: FeedPage[] = [];
  const seen = new Set<string>();
  for (const p of pages) {
    if (p.status !== 200 || p.noindex || p.error) continue;
    if (!publishablePath(p.path)) continue;
    if (seen.has(p.path)) continue;
    seen.add(p.path);
    usable.push(p);
  }

  // A CONFIGURED prefix always wins, and the membership test is the rules
  // module's own — one definition of "this site's article section", so a page
  // in the feed and a finding about the same page can never disagree about
  // what it is. That claim was FALSE until 2026-08-12: this file applied a
  // plain startsWith to the INFERRED prefix, which rules.ts deliberately
  // narrows, so the section index, its pagination, its tag pages and even a
  // '/blog/rss.xml' loc were listed as articles. It calls the predicate now.
  const { inArticleSection } = articleSection(
    // Judged over EVERY row, exactly as runRules does — a section's identity
    // must not depend on which of its pages happened to 200 on this run.
    pages.map((p) => ({ path: p.path, jsonldTypes: typeList(p.jsonldTypes).includes('article') ? ['Article'] : [] })),
    config.articlePathPrefix,
  );

  type Entry = { xml: string; ms: number; iso: string };
  const entries: Entry[] = [];
  for (const p of usable) {
    const declared = typeList(p.jsonldTypes).some((t) => ARTICLE_TYPES.has(t));
    if (!declared && !inArticleSection(p.path)) continue;
    // Rule 3, and the only place it lives: published-else-modified-else-observed,
    // and no entry at all when the page told us nothing.
    const published = atomDate(p.datePublished);
    const updated = published ?? atomDate(p.dateModified) ?? atomDate(p.lastmod);
    if (!updated) continue;
    const url = xmlEscape(`${base}${p.path}`);
    // A page that delivered no <title> still deserves an entry; its path is the
    // most honest title available.
    const title = xmlText(p.title ?? '', MAX_TITLE_CHARS) || xmlEscape(p.path);
    const summary = xmlText(p.description ?? '', MAX_SUMMARY_CHARS);
    const author = xmlText(p.author ?? '', MAX_AUTHOR_CHARS);
    entries.push({
      ms: updated.ms,
      iso: updated.iso,
      xml: [
        '  <entry>',
        `    <id>${url}</id>`,
        `    <title>${title}</title>`,
        `    <link rel="alternate" href="${url}"/>`,
        `    <updated>${updated.iso}</updated>`,
        ...(published ? [`    <published>${published.iso}</published>`] : []),
        ...(author ? [`    <author><name>${author}</name></author>`] : []),
        ...(summary ? [`    <summary>${summary}</summary>`] : []),
        '  </entry>',
      ].join('\n'),
    });
  }

  // Newest first. Sort is stable, so pages sharing a date keep the caller's
  // order and a stable crawl gives byte-identical output — a re-generated feed
  // that changed nothing produces no diff and no churning proposal.
  entries.sort((a, b) => b.ms - a.ms);
  const kept = entries.slice(0, FEED_MAX_ENTRIES);

  const head = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>${xmlEscape(base)}</id>`,
    `  <title>${xmlText(config.siteName || base, MAX_TITLE_CHARS)}</title>`,
    `  <link rel="alternate" href="${xmlEscape(`${base}/`)}"/>`,
    `  <link rel="self" href="${xmlEscape(`${base}/feed.xml`)}"/>`,
    // RFC 4287 §4.1.1: a feed must carry an author unless EVERY entry does, and
    // most of ours won't (a byline is optional markup). The site itself is the
    // honest publisher, so the feed-level author is the site name — not a person
    // we made up, and never applied to an individual entry.
    `  <author><name>${xmlText(config.siteName || base, MAX_AUTHOR_CHARS)}</name></author>`,
    `  <generator uri="https://github.com/citeworthyio/seo-agent" version="${xmlEscape(VERSION)}">seo-agent</generator>`,
  ];
  // The feed's own <updated> is the newest entry's, never `now`: rule 3 applies
  // to the document as hard as it applies to an entry, and a generated-at
  // timestamp would make every regeneration a diff. With NO entries there is no
  // honest answer, so the element is omitted — an empty feed is a document
  // `createFeedProposal` refuses to publish (409), so the only reader of this
  // shape is a caller counting zero.
  if (kept.length) head.push(`  <updated>${kept[0].iso}</updated>`);
  return `${head.join('\n')}\n${kept.length ? kept.map((e) => e.xml).join('\n') + '\n' : ''}</feed>\n`;
}

/**
 * The LIVE title/description for every path a change has ever touched, as
 * `path` → { title?, description? }.
 *
 * "Live" has exactly one definition in this codebase, and it is the one
 * `revertChange` enforces: the HIGHEST-id un-reverted change for a (path,
 * field) is the value in KV, therefore the value the edge serves. Reading it
 * back the same way is what keeps the feed and the site from disagreeing.
 *
 * `new_value` is the FULLY SERVED value, not the approved input —
 * `applyOverride` stores what `storedOverrideValue` produced, so a title
 * already carries the site's brand suffix here, exactly as a reader's browser
 * tab shows it. That is the point: no re-derivation, no second opinion.
 *
 * Ordered by id ASCENDING so a later change simply overwrites an earlier one in
 * the map — same answer as MAX(id), without the correlated subquery.
 */
async function liveTextOverrides(
  deps: Pick<AgentDeps, 'db'>
): Promise<Map<string, { title?: string; description?: string }>> {
  const rows = (
    await deps.db
      .prepare(
        `SELECT path, field, new_value AS newValue FROM changes
          WHERE reverted_at IS NULL AND field IN ('title', 'description') ORDER BY id ASC`
      )
      .all<{ path: string; field: string; newValue: string | null }>()
  ).results;
  const live = new Map<string, { title?: string; description?: string }>();
  for (const r of rows ?? []) {
    if (r.newValue == null) continue;
    const entry = live.get(r.path) ?? {};
    if (r.field === 'title') entry.title = r.newValue;
    else entry.description = r.newValue;
    live.set(r.path, entry);
  }
  return live;
}

/**
 * Generate the current /feed.xml body from the latest SUCCESSFUL crawl (ok = 1
 * — a half-finished run would publish a feed missing the newest half of the
 * site, which reads to a reader as "nothing was published this week").
 *
 * THE FEED SAYS WHAT THE SITE SAYS. The crawl fetches the ORIGIN, so a snapshot
 * title is the title before the edge rewrote it; an approved override never
 * reaches these rows, and until 2026-08-12 the feed published the old copy
 * while every reader and crawler saw the new one. So the live journal is
 * overlaid onto the crawl rows first — title and description ONLY.
 *
 * Nothing else is overlaid, and the overlay cannot change WHICH pages appear:
 * it writes into rows that already exist and never appends one, so a page the
 * crawl excluded (a 404, a noindex, a dateless article) stays excluded no
 * matter how many changes its path has. Dates especially are not overlaid —
 * there is no date override field, and an edited title is not a republication.
 */
export async function generateFeed(
  deps: Pick<AgentDeps, 'db' | 'config'>
): Promise<{ body: string; entries: number; runId: number | null }> {
  const run = await deps.db.prepare('SELECT id FROM crawl_runs WHERE ok = 1 ORDER BY id DESC LIMIT 1').first<{ id: number }>();
  if (!run) return { body: buildAtomFeed([], deps.config), entries: 0, runId: null };
  const rows = (
    await deps.db
      .prepare(
        `SELECT path, status, title, description, noindex, error, jsonld_types AS jsonldTypes, lastmod,
                date_published AS datePublished, date_modified AS dateModified, author
         FROM page_snapshots WHERE run_id = ? ORDER BY path`
      )
      .bind(run.id)
      .all<FeedPage>()
  ).results;
  // Override wins. A field with no live change keeps the crawl's value, and the
  // overlaid text takes the identical decodeEntities → xmlEscape path every
  // other string in the document takes — buildAtomFeed can't tell where a title
  // came from, which is exactly the property that keeps it safe.
  const live = await liveTextOverrides(deps);
  const overlaid = (rows ?? []).map((r) => {
    const o = live.get(r.path);
    if (!o) return r;
    return {
      ...r,
      title: o.title ?? r.title,
      description: o.description ?? r.description,
    };
  });
  const body = buildAtomFeed(overlaid, deps.config);
  // No banned-terms gate, deliberately. Unlike llms.txt this file's prose is
  // ALREADY public in the same words on the page it links to; refusing to
  // publish a feed over a vocabulary preference would hide new articles from
  // every reader while the offending copy stays live on the site.
  //
  // Count entries off the rendered body so buildAtomFeed stays the single place
  // that decides what is listed.
  const entries = body.split('\n').filter((l) => l === '  <entry>').length;
  if (body.length > RESOURCE_MAX_CHARS) {
    throw new ApiError(
      `the generated feed is too large to publish (${entries} entries, ${body.length} chars, max ${RESOURCE_MAX_CHARS})`,
      409
    );
  }
  return { body, entries, runId: run.id };
}

const FETCH_TIMEOUT_MS = 15_000;
const AGENT_UA = `seo-agent/${VERSION} (aeo-audit; +https://github.com/citeworthyio/seo-agent)`;
/** How much of the origin's answer we need to tell a feed from an HTML page. */
const SNIFF_CHARS = 4000;

/** Feed content types, as an independent positive signal. */
const FEED_CONTENT_TYPE = /^application\/(?:atom\+xml|rss\+xml|rdf\+xml|feed\+json)$/;
/** JSON Feed's own self-identification — the spec's required `version` URL. */
const JSON_FEED_VERSION = 'https://jsonfeed.org/version/';
/** RSS 1.0's namespace, without which an `<rdf:RDF>` root is some other RDF document. */
const RSS_1_0_NS = 'http://purl.org/rss/1.0/';

/**
 * Is this response a feed? Answered on the ROOT ELEMENT, never on a substring.
 *
 * The old check was `/<(?:feed|rss)\b/i` anywhere in the sniffed head, and it
 * was wrong in both directions (fresh-eyes audit, 2026-08-12):
 *
 *  - FALSE NEGATIVE. It knew Atom and RSS 2.0 only. An RSS 1.0 document is
 *    rooted at `<rdf:RDF>` and a JSON Feed has no angle bracket at all, so a
 *    site publishing either read as "no feed" and we would have shadowed a
 *    working one at the edge.
 *  - FALSE POSITIVE, the expensive direction. `<feed-widget>` and `<rss-icon>`
 *    are ordinary custom elements in a modern HTML shell, and matching one
 *    blocks the resource — which downstream (the cloud's hand-back) means
 *    DELETING a published feed. So the root element is the only place we look:
 *    markup in the body cannot speak for the document.
 *
 * The content type is an independent positive: a server that declares
 * application/atom+xml is telling us what it serves, and some feeds are gzipped
 * or otherwise unreadable as text by the time we sniff them.
 */
export function looksLikeFeed(body: string, contentType?: string | null): boolean {
  const type = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (FEED_CONTENT_TYPE.test(type)) return true;
  // Strip a BOM, then whitespace, XML declarations / processing instructions
  // (a stylesheet PI above the root is common on feeds), comments and a
  // doctype, until the first real tag — that tag is the root element.
  let head = body.replace(/^\uFEFF/, '');
  for (;;) {
    const next = head.replace(/^\s+/, '').replace(/^<\?[\s\S]*?\?>/, '').replace(/^<!--[\s\S]*?-->/, '').replace(/^<!DOCTYPE[^>]*>/i, '');
    if (next === head) break;
    head = next;
  }
  const root = /^<([A-Za-z_][\w.:-]*)/.exec(head)?.[1]?.toLowerCase();
  if (root === 'feed' || root === 'rss') return true;
  // RDF is a general format; only the RSS 1.0 namespace makes it a feed.
  if (root === 'rdf:rdf' || root === 'rdf') return body.includes(RSS_1_0_NS);
  // JSON Feed: no root element to read, so the format's own version URL is the
  // identification the spec provides.
  if (!root && (type === 'application/json' || /^\s*\{/.test(head))) return body.includes(JSON_FEED_VERSION);
  return false;
}

/**
 * ORIGIN WINS, enforced. Why a site may NOT have a managed feed, or null.
 *
 * Unlike the sitemap's gate there is no crawl finding to lean on — nothing in
 * the pipeline audits feeds — so this asks the origin directly, and the details
 * are load-bearing:
 *
 *  - THE BYPASS HEADER IS MANDATORY. Without it a site already serving OUR feed
 *    would answer this fetch with our own bytes, we would call it the origin's
 *    feed, and the resource would be blocked forever after the first publish.
 *  - THE SNIFF READS THE BODY'S ROOT ELEMENT FIRST, because feeds are served as
 *    text/xml, application/xml, application/atom+xml and (often) text/html by
 *    misconfigured CDNs, while a SPA catch-all answering /feed.xml with 200 HTML
 *    is the single most common shape here and is NOT a feed. A declared feed
 *    content type counts as an independent positive; see `looksLikeFeed`.
 *  - UNREADABLE IS NOT ABSENT. A 403, a 5xx, a REDIRECT or a network error
 *    means we could not see the origin's feed, not that it has none —
 *    publishing over it would shadow a working feed at the edge. Same
 *    fail-closed stance robots.txt takes. Redirects are NOT followed: a hop is
 *    a different URL, following one would let a redirect walk this fetch past a
 *    host's SSRF gate, and a /feed.xml that redirects is not a file we read.
 *
 * Exported so a host can gate a button on the same answer the POST enforces.
 */
export async function feedProposalBlockedReason(
  deps: Pick<AgentDeps, 'config'> & Partial<Pick<AgentDeps, 'originFetch'>>
): Promise<string | null> {
  const originFetch = deps.originFetch ?? fetch;
  const url = `${originReadOrigin(deps.config)}/feed.xml`;
  let status = 0;
  let body = '';
  let contentType: string | null = null;
  try {
    const res = await originFetch(url, {
      headers: { 'user-agent': AGENT_UA, accept: '*/*', [BYPASS_HEADER]: BYPASS_RESOURCE },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      // Manual, not 'follow': a hop leaves the URL a host's SSRF gate approved,
      // and the answer at the other end is not this path's file anyway.
      redirect: 'manual',
    });
    status = res.status;
    contentType = res.headers.get('content-type');
    body = (await res.text()).slice(0, SNIFF_CHARS);
  } catch {
    return 'we couldn’t reach your site to check whether it already publishes a feed — try again once the origin responds.';
  }
  if (status === 404 || status === 410) return null; // no feed there: ours may serve
  if (status !== 200) {
    // A 3xx lands here too, and honestly: we did not read the file. Whatever is
    // at the other end of the hop, it isn't served from this path.
    return `we couldn’t read your /feed.xml (HTTP ${status}) — we won’t publish over a file we couldn’t see. Fix access and try again.`;
  }
  if (looksLikeFeed(body, contentType)) {
    return 'your site already publishes a feed at /feed.xml — we won’t publish one over it. Managed feeds are only for sites that have none.';
  }
  return null; // a 200 that isn't a feed is a catch-all page, not a feed
}

/**
 * Propose the generated /feed.xml for approval. current_value is whatever body
 * is live in KV right now (null on the first ever proposal), so the reviewer
 * sees a real diff and a later revert has something to restore.
 */
export async function createFeedProposal(
  deps: Pick<AgentDeps, 'db' | 'config' | 'overrides'> & Partial<Pick<AgentDeps, 'originFetch'>>
) {
  const spec = fixedResourceSpec('feed_xml');
  const blocked = await feedProposalBlockedReason(deps);
  if (blocked) throw new ApiError(blocked, 409);
  const { body, entries } = await generateFeed(deps);
  // A feed with no entries is not a feed; it tells every reader that subscribes
  // that this site has never published anything.
  if (entries < 1) {
    throw new ApiError(
      'no dated article pages to publish — run a crawl, and check that your articles declare Article JSON-LD with a datePublished',
      409
    );
  }
  const current = await readResource(deps, spec.path);
  console.log(JSON.stringify({ evt: 'feed_proposed', entries, bytes: body.length }));
  return createProposal(
    deps,
    {
      path: spec.path,
      field: 'feed_xml',
      value: body,
      currentValue: current,
      rationale: `generated from the latest crawl (${entries} ${entries === 1 ? 'article' : 'articles'})`,
    },
    () => null // unused: resource fields don't run the description validator
  );
}
