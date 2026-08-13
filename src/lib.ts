/**
 * Public library entry point.
 *
 * Everything a host application needs to run the agent against its own
 * bindings lives here — build a `SiteConfig` from data, assemble `AgentDeps`
 * with your own D1/KV/Queue/Workers-AI handles, and call the pipeline or the
 * action functions directly. The Worker in `src/index.ts` is just one consumer
 * of this surface.
 *
 * This file is re-exports only: no logic, no Env. Anything NOT exported here is
 * internal and may change in any release. This surface is semver-gated — pin it
 * by tag (see "Use as a library" in the README).
 */

// ---------------------------------------------------------------------------
// Config — the site profile, as data.
// ---------------------------------------------------------------------------
export type { SiteConfig, SiteVarEnv } from './config.js';
// findBannedTerm is exported so a host embedding the library can pre-check copy
// against the same matcher the agent enforces, instead of reimplementing \b.
// originReadOrigin/parseOriginFetchBase are exported for the same reason: a
// multi-tenant host that sets ORIGIN_FETCH_BASE must be able to compute the
// EXACT host its own SSRF guards have to gate, with no second implementation.
export {
  resolveSiteConfig, siteConfigFromEnv, parseTerms, findBannedTerm,
  originReadOrigin, parseOriginFetchBase,
} from './config.js';

// ---------------------------------------------------------------------------
// Deps — bindings + config + secrets, as data.
// ---------------------------------------------------------------------------
export type { AgentDeps, AgentSecrets, WorkerEnv } from './deps.js';
export { depsFromEnv } from './deps.js';

// ---------------------------------------------------------------------------
// Pipeline — the run itself, plus each sense as an independently callable step.
// ---------------------------------------------------------------------------
// `claimRun` is how a non-Worker host gets a run id: it atomically inserts the
// run row, or returns null when a run is already in flight.
export { startRun, claimRun, runPipeline, statusData } from './actions.js';
// `extractBodyText` / `MAX_SNAPSHOT_TEXT` are exported for hosts that want the
// same JS-free body-text reading the crawl stores (see PageSnapshot.text).
// `resolveFeedHref` is the decision behind `page_snapshots.feed_href`: given a
// `<link rel="alternate">`'s type and href and the page's URL, the feed that
// page advertises (same-origin → a path, cross-origin → the absolute URL) or
// null. Public so a host writing its own snapshot rows fills the column with
// the same semantics the library reads — and note the warning on it: this is a
// DISCOVERY signal, never an origin-wins one.
export { runCrawl, prunePageSnapshots, extractBodyText, resolveFeedHref, MAX_SNAPSHOT_TEXT } from './crawl.js';
// `articleSection` is the ONE answer to "is this page in the article section",
// and it is public because a host that lists, counts or labels article pages
// must ask it rather than re-deriving a startsWith: an INFERRED section is
// deliberately narrower than its prefix (not the index, not pagination, not tag
// pages, no files), and a second copy of that rule is a host and a finding
// disagreeing about what a page is.
export { articleSection, inferredArticlePrefix, runRules, discoveryFindings } from './rules.js';
export type { ArticleSection } from './rules.js';
export { aeoChecks } from './aeo.js';
export { ingestGsc } from './gsc.js';
export { impactFindings } from './impact.js';
// Override verification — the "is what we approved actually being served" sense,
// plus its serving-path gate. A host that models its own edge passes
// `AgentDeps.serving` (or this function's `evidence` argument) so the sense
// cannot report an outage of a serving path that was never installed; only a
// positive `everServed: false` gates. `servingEverObserved` is the cheap default
// derived from this library's own telemetry — read its caveat before using it.
export { overrideVerificationFindings, verifyOverrides, servingNeverExisted, servingEverObserved } from './verify.js';
export type { ServingEvidence, OverrideEntry } from './verify.js';

// Citations — weekly answer-engine probes and the findings they raise.
export { runCitationProbes, citationFindings, citationConfig } from './citations.js';

// ---------------------------------------------------------------------------
// Actions — listing and lifecycle operations behind the API/MCP/dashboard.
// ---------------------------------------------------------------------------
export {
  // Findings
  listFindings,
  dismissFinding,
  restoreFinding,
  draftFinding,
  // Proposals
  listProposals,
  createProposal,
  decideProposal,
  // Why an already-drafted proposal can no longer be applied (vocabulary drift).
  approvalBlockedReason,
  dryRunDraft,
  // Changes and overrides
  listChanges,
  revertById,
  listOverrides,
  // AEO / citations read models
  listAeoHits,
  listCitations,
  runCitationCheck,
  // Errors
  ApiError,
} from './actions.js';

export { analyticsSummary, analyticsPage, analyticsImpact } from './analytics.js';

// ---------------------------------------------------------------------------
// MCP — the same stateless Streamable HTTP server the Worker mounts, callable
// by a host with its own per-tenant deps. `allowTools` narrows the advertised
// and callable set; a filtered-out tool is invisible to tools/list and answers
// tools/call exactly as an unknown tool does. MCP_TOOLS / READ_ONLY_TOOLS are
// the table a host reads to build that allowlist instead of hard-coding names,
// so a release adding a tool cannot silently widen an existing grant.
// ---------------------------------------------------------------------------
export { handleMcp, MCP_TOOLS, READ_ONLY_TOOLS, WRITE_TOOLS } from './mcp.js';
export type { McpOptions, ToolAccess } from './mcp.js';

// llms.txt — build the answer-engine index from the latest crawl, and propose
// it for approval. Approving publishes it as a KV resource override
// (`resource:/llms.txt`), which the site's injector serves.
export { buildLlmsTxt, generateLlmsTxt, createLlmsTxtProposal, LLMS_TXT_MAX_ENTRIES } from './llmstxt.js';
export type { LlmsTxtPage, LlmsTxtConfig } from './llmstxt.js';

// sitemap.xml — build a sitemap from the crawl and propose it, but ONLY for a
// site whose own sitemap could not serve (origin wins). Approving publishes
// `resource:/sitemap.xml`, which the site's injector serves.
export { buildSitemap, generateSitemap, createSitemapProposal, sitemapProposalBlockedReason, SITEMAP_MAX_ENTRIES } from './sitemap.js';
export type { SitemapPage, SitemapConfig } from './sitemap.js';

// feed.xml — an Atom feed of the site's dated article pages, built from the
// latest crawl, offered ONLY to a site that doesn't already publish one (origin
// wins, asked of the origin itself). Approving publishes `resource:/feed.xml`,
// which the site's injector serves. An entry with no trustworthy date is
// omitted rather than stamped with today — see the header of feed.ts.
// `looksLikeFeed` is public so a host gating its own "publish a feed" button
// answers with THIS detector — root element plus content type — rather than a
// substring match that a `<feed-widget>` in an HTML shell can trip.
export { buildAtomFeed, generateFeed, createFeedProposal, feedProposalBlockedReason, looksLikeFeed, FEED_MAX_ENTRIES } from './feed.js';
export type { FeedPage, FeedConfig } from './feed.js';

// robots.txt — append an explicit AI-crawler policy to the origin's own file
// (or synthesize one when it has none) and propose it for approval. Approving
// publishes `resource:/robots.txt`, which REPLACES the origin's response, so
// the generator is append-only by construction.
export { appendAiPolicy, generateRobotsProposal, AI_POLICY_BEGIN, AI_POLICY_END } from './robotstxt.js';

// Resource overrides — the whole-file half of the override layer. The registry
// pins each field's path and content type, so a host reads it rather than
// hard-coding key names.
export {
  RESOURCE_FIELDS,
  RESOURCE_MAX_CHARS,
  resourceKey,
  readResource,
  isPatternSpec,
  fixedResourceSpec,
  resourcePathFor,
  mdTwinPath,
  mdTwinPathReason,
} from './overrides.js';
export type { ResourceSpec, PatternResourceSpec, AnyResourceSpec } from './overrides.js';
// The title suffix contract: what a stored override value actually is. A host
// that writes overrides outside applyOverride must apply the same rule.
export { withTitleSuffix, storedOverrideValue } from './overrides.js';
// Page override fields. OVERRIDE_FIELDS is the enumeration — a host rendering a
// field picker or validating one reads it rather than listing fields itself.
// The JSON-LD gate is public for the same reason `findBannedTerm` is: a host
// (or a byte-parity edge port) must be able to answer "is this publishable, and
// what exactly gets stored" with THIS function, not a reimplementation — the
// `<`-escaping in its canonical output is what makes the stored value safe
// inside a <script> element.
export { OVERRIDE_FIELDS, checkJsonLd, invalidJsonLdReason, JSONLD_MAX_CHARS } from './overrides.js';
export type { JsonLdCheck } from './overrides.js';

// Drafting — the queue consumer half, and the validator the drafts must pass.
export { draftAndCreate, invalidReason, type DraftAndCreateResult } from './propose.js';
export type { DraftJob, DraftTrace } from './propose.js';
// `fieldForRule` is the drafting DEDUPE KEY, and that is why it is public.
// `draftAndCreate` resolves a job's field as `job.field ?? fieldForRule(job.rule)
// ?? 'description'` and dedupes on the result, so any host that serialises or
// claims drafting work per (path, field) — as a multi-tenant queue consumer
// must — has to derive the field exactly the way this does. Reimplementing the
// rule sets host-side is a mirror that drifts silently the moment a release
// adds a rule, and a claim on a drifted key guards a collision that is not the
// one that happens. The FUNCTION is exported rather than the rule sets on
// purpose: one answer, and no second copy of the mapping to keep in step.
export { fieldForRule } from './propose.js';
// The other half of building a DraftJob by hand: which snapshot value is the
// `current` for a field. Exported beside fieldForRule and for the same reason —
// it is not always the obvious one (`jsonld` is always null; see the function).
export { currentValueFor } from './propose.js';
export type { DraftField } from './propose.js';

// ---------------------------------------------------------------------------
// Data types appearing in the signatures above, so consumers never need to
// reach past this module.
// ---------------------------------------------------------------------------
export type { PageSnapshot, Discovery, DiscoveryMode } from './crawl.js';
export type { Triggered } from './rules.js';
export type { Remediation, RemediationState } from './actions.js';
export type { Phase, Verdict } from './impact.js';
