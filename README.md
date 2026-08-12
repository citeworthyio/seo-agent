# seo-agent

A self-contained Cloudflare Worker that keeps a site's SEO healthy and adapts it to
real search traffic. It crawls the site's own sitemap daily, snapshots exactly what
crawlers receive, diagnoses issues with deterministic rules, drafts constrained
meta-copy proposals with Workers AI, and — only after approval — applies them to the
live site instantly through KV overrides. Every change is journaled and reversible.

It also audits the site's **AEO/GEO posture** — whether AI answer engines (ChatGPT,
Claude, Perplexity, Google AI Overviews, Copilot) can crawl it, read it, and cite it:
llms.txt health, robots.txt AI-crawler policy, and whether pages actually serve
content to non-JS AI fetchers. See [AEO / GEO checks](#aeo--geo-checks-ai-answer-engines).

It pairs with an **edge SEO injector** on the site being managed: a Worker in front
of your site that rewrites each page's `<head>` (title, description, canonical,
OpenGraph/Twitter, JSON-LD) and, crucially, merges this agent's KV overrides over
that computed meta. If your site is a Cloudflare Worker you can add the injector as
middleware; for any other origin behind Cloudflare, run it as a proxy Worker on a
route. The one hard requirement is the KV-merge contract in
[Connecting your site](#connecting-your-site-the-injector-side) below — everything
else about your injector is up to you.

## Hosted option

Self-hosting is the first-class path and this is the whole engine: MIT, no crippled
build, no feature held back for a paid tier. What it costs you is operations — a
Cloudflare account on the Workers Paid plan, a Worker (plus D1, KV and a queue) per
site you manage, your own model calls, your own upgrades when a version lands, and
no support line when something breaks at 3am.

If you'd rather not run it, [**Citeworthy**](https://citeworthy.io) is a hosted
service built on this engine. What it adds over a self-hosted install is the part
that isn't the engine: a managed multi-tenant edge, so one DNS record serves any
site on any hosting platform and there is no per-site Worker to deploy; a review
lane where every proposal is approved or edited by a human first, with a claim guard
that refuses drafts asserting anything not on the page; d14/d28 impact verdicts from
Search Console; AI-traffic and full-traffic analytics an on-page script can't
collect, because crawlers don't run JavaScript; managed llms.txt, markdown twins,
sitemaps and Article JSON-LD served from the edge; and operations — kill switch,
probes, someone on call. There's a free tier.

It's built by the same author, on this engine. The engine is not a demo of it: this
repo is where pipeline behavior lands first, and it stays MIT. Longer write-ups of
how the checks work are at [citeworthy.io/articles](https://citeworthy.io/articles).

## How it works

Daily cron (and `POST /run` on demand):

1. **Crawl** — fetch every sitemap URL, parse the delivered head with HTMLRewriter
   (title, description, canonical, og:image, og:type, JSON-LD types, robots), snapshot
   to D1. The run-over-run diff detects new/removed pages — including pages that appear
   with no deploy (e.g. scheduled content going live at midnight). No usable sitemap
   (missing, empty, or unparseable)? The crawl falls back to a bounded same-origin
   breadth-first link crawl from `/` — robots.txt and `nofollow` honoured, at most
   3 levels deep and never more pages than the page cap — and records which
   discovery mode ran.
2. **Diagnose** — rules produce findings keyed `(path, rule)` with an open/auto-resolve
   lifecycle: injection regressions, missing/short/long descriptions, canonical
   mismatches, sitemap URLs that error or redirect, duplicate titles, missing Article
   JSON-LD, noindex-in-sitemap, long titles, new/removed pages, `sitemap_missing`
   (the site has no sitemap and was crawled from its homepage instead) — plus the
   [AEO/GEO checks](#aeo--geo-checks-ai-answer-engines): llms.txt health, robots.txt
   AI-crawler policy, and an AI-user-agent deliverability sample.
3. **Generate** — a run *enqueues* one drafting job per description- or title-quality
   finding (capped at `MAX_PROPOSALS_PER_RUN`) and returns immediately; a **queue
   consumer** drafts them one at a time with Workers AI. Keeping drafting off the
   request path means a slow or variable model call is isolated to its own message (and
   retried by the queue) instead of stalling the run or blowing an invocation budget.
   Output is validated hard — descriptions on a length window, complete sentence and no
   quotes; titles on the 60-char core / 80-char total bounds, the brand suffix (which
   your injector appends itself, so a draft must never carry it) and "actually
   different from what we serve today". `doubled_title_suffix` needs no model at all:
   dropping the repeated suffix has one right answer, so it is drafted deterministically
   and reviewed through the same proposal flow. `missing_article_jsonld` drafts a
   **structured-data** block rather than copy — see
   [Structured data (JSON-LD)](#structured-data-json-ld). Invalid drafts are dropped and
   the finding re-enqueues next run. A host that raises its own findings can borrow the
   pipeline: `search_impressions_no_clicks` — a page ranking on page one that nobody
   clicks — drafts a **description**, because the description is the part of the snippet
   Google does not rank on and rewriting the title of a page-one result risks the
   ranking that made the click reachable. Its brief is about the click rather than the
   length, and a draft that comes back identical to the description already served is
   rejected, since a rewrite that changes nothing fixes nothing.
4. **Act** — approved proposals become KV overrides (`override:<path>` →
   `{"description": "...", "title": "...", "jsonld": "..."}`) that the site's injector
   merges over its computed meta. Live within the injector's KV cache TTL. Nothing auto-applies unless
   a field is opted into `AUTO_APPLY_FIELDS`.
5. **Sense (optional)** — Google Search Console ingestion pulls page+query daily
   metrics (impressions, clicks, CTR, position) into D1 for CTR-outlier detection,
   striking-distance alerts, and before/after measurement of applied changes.

## Setup

Requirements: a Cloudflare account on the **Workers Paid plan** (the drafting queue
requires it), wrangler ≥ 4, Node ≥ 18, and a site that serves a `sitemap.xml` — a plain
`<urlset>`, or a `<sitemapindex>` whose child sitemaps are fetched one level deep. A site
with no sitemap still audits (the homepage-crawl fallback above), it just gets a
`sitemap_missing` finding — and can have one *generated* from that crawl and
served at the edge (see [Managed sitemaps](#managed-sitemaps)). You also need an
edge injector able to read KV overrides (see [below](#connecting-your-site-the-injector-side)).

```sh
# 1. Clone and install
git clone https://github.com/citeworthyio/seo-agent && cd seo-agent
npm install

# 2. Create the Cloudflare resources
npx wrangler d1 create seo-agent-db
npx wrangler kv namespace create SEO_OVERRIDES
npx wrangler queues create seo-agent-drafts

# 3. Configure — copy the template and fill in your ids + site profile
cp wrangler.example.jsonc wrangler.jsonc     # gitignored; paste the D1 + KV ids, set SITE_URL etc.
cp .dev.vars.example .dev.vars               # gitignored; used for local dev + type generation

# 4. Apply the database schema
npm run db:init

# 5. Set the control-API token (this gates the API, MCP, and dashboard)
openssl rand -hex 32 | npx wrangler secret put AGENT_TOKEN

# 6. Typecheck + deploy, then trigger the first run
npm run deploy
TOKEN=<the token from step 5>
curl -X POST -H "Authorization: Bearer $TOKEN" https://seo-agent.<your-subdomain>.workers.dev/run
```

Then open `https://seo-agent.<your-subdomain>.workers.dev/` in a browser, paste the
token, and review what it found.

### Set up with a coding agent

Using Claude Code (or any coding agent with shell + wrangler access)? Paste this
prompt, answer its three questions, and a working setup lands in about ten minutes:

```text
Set up https://github.com/citeworthyio/seo-agent as the SEO/AEO agent for my site.

Ask me these three things before you start (don't guess):
1. SITE_URL — the site to manage. A sitemap.xml is strongly preferred; without one
   the crawl falls back to a bounded link crawl from the homepage.
2. How the site is fronted: (a) a Cloudflare Worker I can add middleware to, or
   (b) a static/other origin behind Cloudflare — then use the ready-made proxy
   injector in injector/ on a route in front of it.
3. Which optional senses to enable now: Google Search Console (I'd need to
   provide a service-account JSON), AI-traffic telemetry (bind the agent's D1
   into my injector/Worker), citation probes (CITATION_QUERIES plus at least
   one engine key — note Gemini grounding needs a billing-linked Google
   project; unbilled keys get instant 429s).

Then, with wrangler against my Cloudflare account:
1. Clone the repo and npm install.
2. Create the resources: wrangler d1 create seo-agent-db, wrangler kv namespace
   create SEO_OVERRIDES, wrangler queues create seo-agent-drafts.
3. cp wrangler.example.jsonc wrangler.jsonc and fill in the resource ids and my
   site profile (SITE_URL is required; the comments explain every var; leave a
   feature var "" to keep that feature off). cp .dev.vars.example .dev.vars.
4. npm run db:init to apply schema.sql.
5. openssl rand -hex 32, store it with wrangler secret put AGENT_TOKEN, and
   give it to me for the dashboard/MCP.
6. npm run deploy, then POST /run with the bearer and poll /status until the
   first pipeline run completes.
7. Wire the injector side per the README's "Connecting your site": merge the KV
   overrides in my existing Worker, or configure injector/wrangler.jsonc from
   its example and deploy it — ask me before putting anything on a route in
   front of my live site.
8. Verify end-to-end and show me: the /status output, open findings, the
   dashboard URL, and the MCP connect command
   (claude mcp add --transport http seo-agent https://<worker-host>/mcp
    --header "Authorization: Bearer <token>").

Safety rails: never commit wrangler.jsonc, .dev.vars, or any secret; ask before
changing anything that serves my live site; leave AUTO_APPLY_FIELDS empty so
nothing ever changes the site without my approval.
```

The repo is built for this: one config file with annotated vars, idempotent
schema, no migrations, and every feature dormant until its var/secret exists —
an agent can't half-configure it into a broken state.

### Connecting your site (the injector side)

The agent applies changes by writing to KV; your injector reads them. Bind the **same
KV namespace** you created above into your site's injector Worker and merge overrides
over the meta you already compute, per this contract:

- **Key:** `override:<pathname>` — `override:/` for the home page, `override:/blog/x` etc.
- **Value:** a JSON object of overridable fields — `description`, `title` and/or `jsonld`.
- **Read** with a short `cacheTtl`, and **fail open**: any KV miss or error must serve
  your computed meta unchanged, so a problem here can never take the site down.

`jsonld` is the JSON-LD document as **JSON text, with no `<script>` wrapper** — the
wrapper is the injector's job, so the same stored bytes work whether you inline them,
serve them from a template, or hand them to HTMLRewriter. The agent stores it already
validated and canonicalized, with `<` and `>` written as `\u003c` / `\u003e`, so the
value is inert inside a `<script>` element. Add it to the page's head **additively** —
a page that already ships JSON-LD keeps its own block and gets this one too, which is
valid and is what consumers expect.

```ts
// In your injector, after computing `meta` for the route:
const raw = await env.SEO_OVERRIDES.get(`override:${pathname || '/'}`, { cacheTtl: 300 });
if (raw) {
  try {
    const o = JSON.parse(raw) as { title?: string; description?: string; jsonld?: string };
    if (o.title) meta.title = o.title;
    if (o.description) meta.description = o.description;
    // Belt: the stored value cannot contain `<`, so a value that does was not
    // written by this agent — publish nothing rather than markup.
    if (o.jsonld && !o.jsonld.includes('<')) meta.jsonLdBlocks.push(o.jsonld);
  } catch { /* fail open — keep computed meta */ }
}
```

**No Worker on your origin?** (a static Pages site, an S3 bucket, any origin behind
Cloudflare you can't add middleware to.) Use the ready-made **proxy injector** in
[`injector/`](injector/) — a standalone Worker you deploy on a route in *front* of
the site. It proxies every request to your origin and merges the same KV overrides
into HTML responses with HTMLRewriter, fail-open, no origin changes. Copy
`injector/wrangler.example.jsonc` → `wrangler.jsonc`, set the route, `ORIGIN_HOST`,
and the shared `SEO_OVERRIDES` namespace, then `wrangler deploy -c injector/wrangler.jsonc`.

**Is it actually serving?** The `injection_regression` sense (`src/verify.ts`) answers
that on every run without any configuration: it compares each approved override in KV
against what the crawl really received, and files a critical per page that disagrees —
a fail-open route miss, a wrong KV binding, a cache pinned to a pre-override copy, a
deploy that dropped the SEO Worker.

That finding says *"your SEO layer stopped running"*, which is only true if it was ever
running. A site that approves overrides **before** the injector is deployed would
otherwise get a page-by-page incident for a layer it never installed. So the sense takes
optional **serving-path evidence** — `AgentDeps.serving`, or the third argument to
`overrideVerificationFindings(deps, snapshots, evidence)`:

| `evidence.everServed` | Behaviour |
| --- | --- |
| absent / `undefined` / `null` | Findings emitted — unchanged, and the default everywhere |
| `true` | Findings emitted |
| `false` | Findings **withheld** — zero triggered, so any row a previous run opened auto-resolves |

The asymmetry is deliberate: only **positive knowledge** that no serving path ever
existed suppresses the finding. An unknown (a binding you don't have, a query that
threw) never does — silently resolving a real outage on a failed read is the
unrecoverable error; a false alarm is the recoverable one. Self-hosted deployments set
nothing and see no change. `servingEverObserved(db)` derives a cheap answer from this
repo's own `aeo_hits` telemetry, but note the caveat in its doc comment: those rows are
pruned on a retention window, so a long-quiet site that *was* live can eventually read
as `false`. A host with a durable "ever live" fact should pass that instead.

**Twinned pages.** A host that serves a readable twin of a page through its own edge
(say, a markdown copy answering for a JS-shell page) can pass the second kind of
evidence: `AgentDeps.twinned`, a set of page paths, read only by the
`ai_page_body_empty` sense. The rule's measurement — the raw HTML has no visible body
text — stays true of such a page; what stops being true is the claim that AI crawlers
see nothing there, and only the host knows that. A twinned path is still sampled (the
blocked and error senses keep measuring it), but `ai_page_body_empty` is withheld, and
any row a previous run opened auto-resolves exactly as in the table above. Paths must
match `PageSnapshot.path` exactly (leading slash, no trailing slash, no query string),
and a host must only include a path while its serving layer is actually live — a twin
nobody can fetch must not suppress a true finding. Self-hosted deployments set nothing
and see no change.

### Structured data (JSON-LD)

`jsonld` is a page override field like `title` and `description`, and rides the same
lifecycle: a finding, a drafted or hand-written proposal, an approval, a KV write, a
journal row, a revert. The stored value is the JSON-LD document as **JSON text with no
`<script>` wrapper**; the injector adds the wrapper when it serves the page.

**What raises it.** One rule, `missing_article_jsonld`: a page under
`ARTICLE_PATH_PREFIX` that delivers no `Article` node. Breadth is deliberately narrow —
`Organization`, `FAQPage`, `Product` and friends are claims about the business rather
than about what is on the page, so they are not something a per-page pipeline grounded
in a crawl should be inventing.

**What a draft may say.** The drafting prompt is built around refusing to invent. A
wrong meta description is bad copy; a wrong `datePublished` or a fabricated `author` is
a machine-readable falsehood republished under your name, which search and answer
engines treat as fact and no reader ever sees to correct. So the model is given only
what the crawl observed — the page title, the meta description, and the body excerpt
when `ARTICLE_API_TEMPLATE` is configured — and is told to **omit** any field it cannot
read off the page. A minimal `Article` with a correct `headline` is a complete fix.

**Validation** (identical at draft, at manual proposal, and at apply — a draft that
fails it is dropped, never stored):

- parses as JSON, to an object or a non-empty array of objects;
- every node carries an `@context` referencing schema.org and a non-empty `@type`;
- the canonical serialization is at most 8192 characters.

On success the value is **re-serialized** rather than merely accepted: `<` and `>` are
written as `\u003c` / `\u003e`. Those are ordinary JSON escapes — a parser yields the
original characters, so the document is unchanged for any consumer — but the stored
bytes cannot close the enclosing `<script>` element or open an HTML comment. That is
why the check normalizes instead of rejecting `</`: escaping `<` closes every spelling
of the trick at once, including a `<` that arrives via a JSON `\u` escape. No HTML
entities are used anywhere — `&lt;` inside JSON-LD is data, and an entity would change
the value.

**Injection is additive.** A page that already has JSON-LD keeps its own block and gets
this one as well. Multiple `ld+json` blocks are valid and consumers union them; deciding
that one of two `Article` nodes should win is a merge policy, and there is no honest way
to pick one without parsing the origin's block. Adding is the behaviour that cannot
silently delete a publisher's own markup.

**Not verified.** The `injection_regression` sense proves title and description are
being served by comparing KV against the crawl. It does not check `jsonld`: the crawl
records which `@type`s a page delivered, never the JSON-LD source, so there is nothing
to compare byte-for-byte and a weaker presence check would overstate what it knows.

Hand-write one through the same gate:

```bash
curl -X POST "$AGENT/proposals" -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"path":"/articles/caching","field":"jsonld",
       "value":"{\"@context\":\"https://schema.org\",\"@type\":\"Article\",\"headline\":\"How caching works\"}"}'
```

## Google Search Console sensing (optional but recommended)

Cloudflare sees traffic after the click; only Search Console knows impressions,
queries, positions, and the clicks that didn't happen — the fuel for CTR optimization
and for measuring whether an applied change worked. Everything still runs on
Cloudflare; GSC is a read-only feed pulled by the Worker.

1. In [Google Cloud Console](https://console.cloud.google.com), create (or pick) a
   project, then **APIs & Services → Library → "Google Search Console API" → Enable**.
2. **IAM & Admin → Service Accounts → Create service account.** Name it (e.g.
   `seo-agent`). No project roles are needed — access is granted in Search Console,
   not IAM.
3. On the new service account: **Keys → Add key → Create new key → JSON.** A key file
   downloads.
4. Copy the service account's email (`seo-agent@<project>.iam.gserviceaccount.com`).
5. In [Search Console](https://search.google.com/search-console): your property →
   **Settings → Users and permissions → Add user** → paste the service-account email →
   permission **Restricted** (enough for Search Analytics reads).
6. Store the key as a Worker secret (never commit it):

   ```sh
   npx wrangler secret put GSC_SERVICE_ACCOUNT_JSON < /path/to/key.json
   ```

Ingestion activates automatically on the next run. `GSC_PROPERTY` must match the
property type — `sc-domain:example.com` for domain properties, the full URL for
URL-prefix properties. Note: GSC data lags ~2 days, and a brand-new property starts
with almost no history.

## AEO / GEO checks (AI answer engines)

Classic SEO gets you ranked; AEO/GEO gets you **cited** — by ChatGPT, Claude,
Perplexity, Google AI Overviews, and Copilot. Three facts drive what this module
checks (all as of 2026):

- **AI crawlers and user-request fetchers do not execute JavaScript.** GPTBot,
  ClaudeBot, PerplexityBot, and the live fetchers (ChatGPT-User, Claude-User,
  Perplexity-User) read raw HTML. A client-rendered SPA that serves an empty shell
  is invisible to them at both index time and answer time, no matter how good its
  `<head>` is.
- **Blocking the wrong bot silently removes you from AI answers.** Answer-engine
  crawlers (OAI-SearchBot, Claude-SearchBot, PerplexityBot, the user-fetchers —
  plus Googlebot, which feeds AI Overviews/AI Mode, and Bingbot, which grounds
  Copilot) must stay allowed if you want citations. Training-only crawlers
  (GPTBot, ClaudeBot, CCBot, Google-Extended, Applebot-Extended…) are a policy
  choice with **zero** citation cost either way.
- **llms.txt is cheap insurance, not a lever.** Log studies show most llms.txt
  files are never fetched by the big engines — but agent tooling and RAG pipelines
  do use it, it costs almost nothing to serve, and a **soft-404** (a catch-all
  that answers `200` with your HTML shell) is actively worse than a clean 404
  because it feeds agents a misleading non-answer.

The checks run inside every pipeline run (no extra setup, ~6 extra fetches) and
emit findings through the same open/auto-resolve lifecycle as every other rule:

| Rule | Severity | Fires when |
| --- | --- | --- |
| `ai_page_body_empty` | high | A sampled content page serves < 200 chars of visible body text to an AI-bot UA and has no `articleBody` JSON-LD fallback — the page is unreadable/uncitable for AI engines |
| `ai_page_blocked` | high | A sampled page answers 403/429/451 to the AI-bot UA while the plain crawl got 200 — an edge/WAF/bot-management rule is blocking AI crawlers |
| `robots_blocks_ai_bot` | high | robots.txt blocks an answer-engine crawler at `/` — silent removal from that engine's answers |
| `llms_txt_soft_404` | high | `/llms.txt` (or `/llms-full.txt`) answers 200 with HTML — a catch-all shell misleading AI agents |
| `robots_txt_unreachable` | medium | robots.txt is absent or unusable |
| `llms_txt_missing` | medium | No `/llms.txt` |
| `robots_no_ai_policy` | info | robots.txt names no AI crawler — implicit allow-all works, but explicit policy documents intent and survives injected/managed robots.txt defaults |
| `llms_full_txt_missing` | info | `/llms.txt` exists but the optional full-content `/llms-full.txt` doesn't |
| `aeo_check_error` | info | A check couldn't run this pass (transient fetch failure) |

Configuration: `AEO_CHECKS` (default on; `"false"` disables) and `AEO_BOT_UA`
(the UA for the deliverability sample; defaults to a GPTBot user agent). The
sample prefers pages under `ARTICLE_PATH_PREFIX` when set, falls back to all
content pages when none match, and rotates which pages it checks day to day.

### Recommended robots.txt AI policy

If `robots_no_ai_policy` nags you, this is the block it wants — explicit per-bot
groups that document intent and take precedence over any injected or managed
defaults. Keep the answer-engine group allowed; flip the training group to
`Disallow: /` if you don't want your content in training corpora (it costs no
citations):

```txt
# AI answer engines & user-triggered fetchers (citation surfaces)
User-agent: OAI-SearchBot
User-agent: ChatGPT-User
User-agent: Claude-SearchBot
User-agent: Claude-User
User-agent: PerplexityBot
User-agent: Perplexity-User
User-agent: Meta-WebIndexer
User-agent: meta-externalfetcher
User-agent: DuckAssistBot
User-agent: MistralAI-User
User-agent: Amazonbot
User-agent: Applebot
Allow: /

# Model-training crawlers (allow or disallow — your policy, zero citation cost)
User-agent: GPTBot
User-agent: ClaudeBot
User-agent: CCBot
User-agent: Google-Extended
User-agent: Applebot-Extended
User-agent: meta-externalagent
User-agent: Bytespider
Allow: /

User-agent: *
Allow: /

Sitemap: https://example.com/sitemap.xml
```

Also check your CDN: Cloudflare zones onboarded after mid-2025 default to
**blocking** AI crawlers (Security → Settings → *Bot traffic*, and the AI Crawl
Control dashboard). robots.txt allows mean nothing if the edge 403s the bot —
that's exactly what `ai_page_blocked` catches.

### Serving llms.txt and fixing `ai_page_body_empty`

- **Static sites:** generate `llms.txt` (a markdown index: one `[title](url):
  summary` line per page) and optionally `llms-full.txt` (full corpus) at build
  time, next to your sitemap. On SPA-style hosts with a catch-all, real files are
  also what fixes the soft-404.
- **Worker-fronted sites:** serve both from your data layer in the edge Worker,
  exactly like a sitemap.
- **`ai_page_body_empty` on a CSR SPA** has three fixes, in order of strength:
  server-side/static rendering; an **AI content lane** — your injector detects AI-bot
  UAs and injects the page's full content HTML into the body at the canonical URL
  (leave Googlebot/Bingbot out of the UA list: they render JS and see the real page,
  which also keeps you clear of cloaking concerns; send `Vary: User-Agent`); or, at
  minimum, full text in the Article JSON-LD's `articleBody`, which the check accepts.

```ts
// AI content lane, sketched (in your injector, alongside the KV-override merge):
const AI_BOT_RE = /GPTBot|OAI-SearchBot|ChatGPT-User|ClaudeBot|Claude-User|Claude-SearchBot|PerplexityBot|Perplexity-User|meta-external|Meta-WebIndexer|Amazonbot|CCBot|MistralAI-User|DuckAssistBot/i;
if (AI_BOT_RE.test(request.headers.get('user-agent') || '') && contentHtml) {
  rewriter = rewriter.on('div#root', { element: (el) => el.setInnerContent(articleHtml(contentHtml), { html: true }) });
  headers.append('vary', 'User-Agent');
}
```

### Markdown for agents

Agents increasingly negotiate for markdown instead of HTML: they send
`Accept: text/markdown` (possibly alongside `text/html`) and expect
`content-type: text/markdown; charset=utf-8` plus an `x-markdown-tokens`
estimate — the convention Cloudflare's *Markdown for Agents* feature
established. That feature is **Pro plan and up**, and its HTML→markdown
conversion can't help a CSR SPA anyway (converting an empty shell yields
nothing). This project gives you the same behavior on any plan:

- **The proxy injector serves it for free.** Publish a `<path>.md` twin next to
  each page at your origin (e.g. `/eo/some-page.md` beside `/eo/some-page`) —
  for static sites, emit them at build time from the same data as the HTML.
  The injector's **markdown lane** (on by default; `MARKDOWN_LANE: "false"`
  disables) answers any `Accept: text/markdown` GET or HEAD on a clean URL with
  the twin, sending `content-type: text/markdown`, `x-markdown-tokens`,
  `content-signal`, and `Vary: accept`, and falls through to the normal proxy
  when no twin exists.
- **No twins at your origin? Publish them as resources.** The `md_twin` resource
  field takes a page path and stores that page's twin at `resource:<path>.md`
  through the normal propose → approve → apply → revert lifecycle (bodies come
  from you — the library never generates them). The injector reads a published
  twin only when the origin has none: on the Accept lane, and on a literal `.md`
  URL the origin 404s. An origin that emits its own twins is never shadowed, and
  ordinary traffic pays no extra lookup. `llms_full_txt` is the matching fixed
  field for `/llms-full.txt`.
- **Worker-fronted sites** should negotiate directly: on a content route whose
  `Accept` includes `text/markdown`, return the page as markdown from your data
  layer (and serve the same document at `<path>.md`), with the same three
  headers. Advertise it with
  `<link rel="alternate" type="text/markdown" href="<path>.md">` and a line in
  your `llms.txt`.
- If your policy differs from allow-all, also send a
  [`Content-Signal`](https://contentsignals.org) header that matches your
  robots.txt.

### Managed sitemaps

A site whose own `/sitemap.xml` is missing, empty, or unparseable can have one
built from the crawl the agent already did, and served at the edge like any
other resource override:

- `createSitemapProposal()` builds a `<urlset>` from the latest **successful**
  crawl and parks it as a proposal on the `sitemap_xml` field. A human approves
  it; approval writes `resource:/sitemap.xml`, which the injector serves.
- **Origin wins, enforced.** The offer exists only while the `sitemap_missing`
  finding is open — the crawler's own verdict that discovery had to fall back to
  a homepage crawl. The first run a real sitemap parses, that finding resolves
  and the offer disappears with it; the injector never shadows an origin that
  serves its own sitemap, because no key is ever published for such a site.
- **Nothing invented.** Every `<loc>` is a page the crawl fetched with a 200 and
  that isn't noindexed. No `<priority>`, no `<changefreq>` (Google ignores both),
  and `<lastmod>` **only** where the crawl actually observed one — stamping every
  URL with the crawl time is how sites get their `lastmod` ignored wholesale.
- Re-generate after any crawl to refresh it; reverting the change deletes the
  key and hands the path straight back to your origin.
- **Discovery always asks the origin.** The crawl fetches `/sitemap.xml` with
  `x-seo-agent-bypass: resource`, so it reads YOUR sitemap, never the one we
  publish. A managed sitemap therefore can't feed itself, can't resolve its own
  finding, and can't outlive the day your platform starts emitting one.

### Managed Atom feeds

The sitemap's sibling, for the surface most content sites lost when their CMS
stopped generating one. A site that serves no feed at `/feed.xml` can have an
Atom 1.0 feed built from the same crawl and served at the edge as a resource
override:

- `createFeedProposal()` builds the feed from the latest **successful** crawl and
  parks it as a proposal on the `feed_xml` field. Approval writes
  `resource:/feed.xml`, which the injector serves; reverting deletes the key and
  hands the path back to your origin.
- **Which pages are in it:** 200, not noindexed, and article-shaped — the page's
  JSON-LD declares an Article type, or it sits under `ARTICLE_PATH_PREFIX` (or
  the article section the crawl inferred). Newest first, capped at 50 entries.
- **Origin wins, enforced.** `feedProposalBlockedReason()` asks your origin for
  `/feed.xml` with `x-seo-agent-bypass: resource` — so it can never mistake our
  own published feed for yours — and blocks the offer when the body is a real
  feed (`<feed`/`<rss`). A 200 HTML catch-all is not a feed; a 403, 5xx or
  network error blocks too, because "we couldn't see it" is not "you have none".
- **No invented dates.** Atom makes `<updated>` mandatory per entry, which is why
  most generators stamp today's date on a whole archive. This one uses the page's
  own `datePublished`, else `dateModified`, else an observed sitemap `lastmod` —
  and **omits** an article that has none. An article missing from your feed is a
  page that should declare an Article JSON-LD `datePublished`.

### AI traffic telemetry

Which AI engines actually read your site? GA-style analytics can never tell you —
crawlers don't run JavaScript. The telemetry tap records it at the edge instead:

- **Setup (proxy injector):** bind the agent's D1 database into the injector as
  `TELEMETRY` (see the commented block in `injector/wrangler.example.jsonc`) and
  redeploy. **Worker-fronted sites:** bind the same database (any binding name)
  and insert into `aeo_hits` from your edge handler — copy the injector's
  `tapAeo()` (~30 lines).
- **What's recorded — AI-relevant traffic only:** requests whose UA matches a
  known AI crawler (which bot, path, status, and whether the markdown twin /
  AI content lane / plain HTML was served), human clicks arriving with an AI
  engine Referer (chatgpt.com, perplexity.ai, claude.ai, gemini, copilot, …),
  human clicks arriving with a SEARCH engine Referer (Google incl. every ccTLD,
  Bing, DuckDuckGo, Yahoo, Brave, Ecosia, Startpage, Qwant, Kagi, Mojeek,
  Yandex, Baidu, Naver, Seznam), and markdown-lane responses. Ordinary traffic
  is never written. Fire-and-forget
  via `waitUntil`, fail-open, pruned after 90 days.
- **Four kinds** land in `aeo_hits.kind`: `crawler` (known AI-bot UA),
  `referral` (human from an AI engine), `search` (human from an organic search
  engine), `agent` (unknown client that negotiated markdown). Classification is
  by referring **hostname**, anchored — both lists are tested against the host,
  never against the full referrer URL, so a search for `is claude.ai good`
  cannot be counted as an AI referral. An AI host that lives under a search
  engine's domain — `gemini.google.com`, `copilot.microsoft.com` — is always
  `referral`: the AI check runs first and wins. A same-site referrer is
  internal navigation and is never recorded.
- **The limit of host-level classification.** Everything above is decided from
  the hostname alone, which is all a modern referrer carries. Where an AI
  surface answers from the *same host* as that engine's ordinary web search, we
  cannot tell them apart and the visit is recorded as `search`. That is the
  case today for **Google AI Mode and AI Overviews** (`www.google.com`), **Bing
  Copilot's in-page answers** (`www.bing.com`), DuckDuckGo's AI chat
  (`duckduckgo.com`) and Kagi's assistant (`kagi.com`). Only the query string
  would separate them, and we do not store or inspect it. So the honest
  guarantee is narrower than "AI traffic is never relabelled as organic
  search": *an AI referrer we can identify by host is never relabelled.* AI
  answers served from a search engine's own search host are counted as search,
  and your AI numbers are a floor, not a total.
- **Only the referring HOSTNAME is stored** — never the path or query. Search
  *terms* are not in the referrer and haven't been for years: browsers default
  to `Referrer-Policy: strict-origin-when-cross-origin`, so a Google referral
  arrives as `https://www.google.com/`. You learn which engine sent the visit,
  never what they typed.
- **Read it:** dashboard cards (AI crawls / AI referrals / search referrals,
  7d), `GET /aeo/hits`,
  the `list_crawler_hits` MCP tool, and two low-noise findings —
  `ai_crawlers_silent` (tap active ≥14 days, zero AI-crawler hits) and
  `ai_crawler_errors` (a bot getting >20% errors on content responses —
  html/lane/md serves only, and only on pages the crawl knows from the sitemap;
  asset fetches and vulnerability scanners spoofing bot UAs against junk paths
  don't count).
- Note: Google AI Mode clicks carry `noreferrer` and are invisible to referral
  telemetry everywhere, not just here.

### Citation probes

The outcome metric: do the engines **cite you** for the queries you care about?

- **Configure:** set `CITATION_QUERIES` (a JSON array or `|`-separated list of
  10–30 queries) and at least one engine key. **Cheapest-first:** `GEMINI_API_KEY`
  (Google AI Studio) uses Gemini's Google-Search grounding — note that grounded
  requests require a **billing-linked** Google project (Tier 1; a fresh unbilled
  key gets instant 429s). At weekly probe volume the cost is ≈$0 within the
  monthly grounded allowance. Alternatives: `PERPLEXITY_API_KEY`,
  `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` (~$1–2/month each at this volume, no
  billing-tier dance).
- **Cadence:** probes ride the daily cron once a week (`CITATION_CRON_DAY`,
  default Monday UTC; idempotent per day), or on demand via
  `POST /aeo/citations/run` / the `run_citation_check` MCP tool.
- **Results:** per engine × query — cited or not, rank among the answer's
  sources, and the cited URL — in `GET /aeo/citations`, the `list_citations`
  MCP tool, and a dashboard card. Deltas become findings: `citation_lost`
  (medium — was cited, isn't anymore; stays open until regained) and
  `citation_gained` (info).
- Caveat: engine APIs are a *proxy* for the consumer UIs (different retrieval
  stacks). Track the deltas, not the absolute numbers.

## Analytics

The agent keeps a longitudinal record of how the site is doing and whether its
own changes helped — assembled read-only by `analytics.ts` and surfaced on the
dashboard, over the API, and via MCP.

**What's measured**

- **Search performance over time** — GSC clicks, impressions, CTR, and average
  position, summed across all pages, daily for 90 days.
- **AI traffic** — daily crawler / referral / agent / search counts for 30 days, plus
  **write-once weekly rollups** (`aeo_weekly`): a completed ISO week is rolled up
  on the first run after it closes — while every hit is still inside the 90-day
  `aeo_hits` retention, so the write is complete — and never overwritten
  afterwards. Weeks fully inside retention at first rollup are therefore
  permanent; on an upgrade arriving with ~90 days of pre-existing hits, weeks the
  prune has already eaten into are skipped, not frozen wrong. Also the top AI
  bots of the last 7 days.
- **Citations over time** — probe results (per engine × query: cited, rank),
  bounded at the most recent 4,000 rows — decades of history at weekly cadence.
- **Open findings over time** — a daily open-count series by severity for 90
  days, computed from the findings' `created_at` / `resolved_at`.
- **Per-change impact** — did each applied override help or hurt the page it
  changed? (below)

**GSC backfill.** GSC sensing ingests only a trailing ~3-day window per run, so
a fresh install has almost no history. When the sense runs against a database
with fewer than 30 distinct dates of GSC data, it **backfills ~90 days**
(date-chunked, paged, capped at 40 API calls, `INSERT OR REPLACE` so overlap is
harmless). Effectively one-shot: as soon as 30 distinct dates exist the trigger
is false forever. A property that simply doesn't have 30 days of data yet (young,
or too small to register daily impressions) re-attempts on each daily run — a
few bounded calls against a many-thousands daily GSC quota — and self-resolves
once enough days accrue. On a very large property the call cap is a safety
valve: up to 40 calls' worth of history is taken and the rest forgone (logged as
`gsc_backfill_capped`). It only runs where GSC is configured.

**Change-impact verdicts — correlation, not causation.** For every un-reverted
change the impact engine compares GSC metrics for the changed page across a
**before** window (ending the day before the change) and an **after** window
(starting 4 days later, after a 3-day settle gap), at two ages: **d14** (14-day
windows) and **d28** (28-day). Clicks and impressions are stored as **per-day
rates** so unequal effective windows still compare; CTR and position are
**impression-weighted**. Computability is decided from the GSC data's own
`MAX(date)` (not the wall clock), so a phase is only judged once its after-window
is actually covered — d14 at ~change+18d, d28 at ~change+31d (plus GSC's 2-day
lag). A change is frozen once its d28 verdict lands; reverted changes get no new
verdicts.

The verdict is a **pure, unit-tested** function with blunt, named thresholds:

- **`insufficient_data`** (a first-class, common outcome) — the two windows total
  under **50 impressions**, or either window has no data.
- **`helped`** — relative CTR rises **≥ +15%**, or average position improves by
  **≥ 1.0** (lower is better) without impressions dropping more than **20%**.
- **`hurt`** — the mirror: CTR falls **≤ −15%**, or position worsens by **≥ 1.0**
  without an impression surge (>20%) that would mechanically explain it.
- **`neutral`** — no strong signal, or conflicting helped-and-hurt signals.

Every denominator is guarded (a zero baseline CTR or position simply isn't
evaluated). **A `hurt` verdict is a prompt to look, never proof the change caused
the drop** — SEO moves for algorithm updates, seasonality, competitors, and
query-mix drift too. A latest-phase `hurt` on an un-reverted change opens a
`change_hurt` finding ("consider reverting change #N"); a `helped` opens an
info-level `change_helped`. Both re-trigger while the state holds and auto-resolve
when the change is reverted or the verdict moves.

**API** (all bearer-gated, and degrade to empty on a DB that predates the new
tables — never 500):

| Endpoint | What it does |
| --- | --- |
| `GET /analytics/summary` | The whole dashboard payload: `gsc` (active + 90d daily), `aeo` (30d daily + weekly rollups + top bots 7d), `citations` (active + series, newest 4,000), `findings` (90d open-count series), `changes` (each with its latest verdict) |
| `GET /analytics/page?path=/x` | One page: 90d GSC series, its changes with their impact rows, 30d AI-hit counts |
| `GET /analytics/impact` | Every `change_impact` row joined with its change (path, field, applied_at, verdict) |

**MCP:** `get_analytics` (the `/analytics/summary` object) and `get_change_impact`
(impact rows, optionally for one `change_id`, plus the verdict methodology).

**Upgrading?** The engine adds two tables (`change_impact`, `aeo_weekly`). Re-run
`npm run db:init` (idempotent) once to create them — until then the analytics
endpoints degrade to empty rather than error.

## Findings lifecycle

Findings are **sensors, not tickets**. Each is a persistent condition keyed
`(path, rule)`: it opens the first run its condition triggers, stays open while it
keeps triggering, and **auto-resolves** the first run it stops — no one closes a
finding by hand in the common case. Event-style rules (`new_page` / `removed_page`)
resolve the same way on the following run.

**Remediation state.** Every listed finding carries a `remediation` field derived
from its latest linked proposal (`proposals.finding_id`), so the wall of findings
reads as a live queue:

| `remediation.state` | Meaning | Dashboard |
| --- | --- | --- |
| `proposal_pending` | A draft is awaiting a human decision | "proposal pending" → links to the Proposals tab |
| `applied_awaiting_recrawl` | The fix is live; the finding clears on the next crawl | "fix applied — confirming next crawl" chip |
| `proposal_rejected` | The latest proposal was rejected | — |
| `null` | No active remediation (none, or reverted) | — |

Proposal status alone is authoritative: reverting a change flips its proposal off
`approved` to `reverted`, so an `approved` proposal always has a live change.

**Dismiss = mute until restored.** Auto-resolve is for conditions that *cleared*.
For a finding that is real but you never intend to act on (e.g. a `removed_page`
for a page you deleted on purpose), **dismiss** it: it leaves the open list and,
unlike auto-resolve, future crawls will **not** re-open the same `(path, rule)`.
A `(path, rule)` is muted iff its most recent findings row is `dismissed`;
**restore** flips that row to `resolved`, lifting the mute so the next crawl
re-opens it if the condition still holds. This needs **zero schema change** — it
reuses `status` (a comment-enum, never a CHECK constraint) and `resolved_at` (the
generic closed-at, so a dismissed finding drops out of the open-count series at
dismissal time). Open counts, the Findings badge, and the open-findings series all
count `open` only.

- `POST /findings/:id/dismiss` — mute an open finding (409 unless open, 404 unknown)
- `POST /findings/:id/restore` — un-mute a dismissed finding (409 unless dismissed)
- `POST /findings/:id/draft` — **Draft fix**: for an open, fixable finding with no
  live proposal *for that rule's field*, enqueue the same drafting job the pipeline
  would; the queue consumer creates the proposal (idempotent — a no-op if one already
  exists). Gating is per `(path, field)`, so a page's pending title proposal never
  blocks a description draft, or vice versa.
- **MCP:** `dismiss_finding`, `restore_finding`; `list_findings` gains a `dismissed`
  status and returns `remediation` + `draftable` on every row.

## Review dashboard

A self-contained human UI is served by the Worker itself at **`GET /`** (and
`/dashboard`) — zero dependencies, zero build step, theme-aware, mobile-friendly.
The page is public (it holds no secrets); you paste the `AGENT_TOKEN` once and it
is kept in `localStorage` and sent as the bearer on every API call.

It's organized as five tabs, each deep-linkable by URL hash — back/forward and
bookmarks work, and an unknown/missing hash resolves to Overview (through a fixed
whitelist, never string-interpolated):

- **Overview** (`#overview`) — status cards (pending / open findings / applied /
  GSC freshness / AI crawls / AI referrals / cited) and the last-run line. Every
  card is a link that routes into the tab that drills into it.
- **Findings** (`#findings`) — the open-findings table (severity / rule / path /
  detail / remediation), each row with a **Dismiss** action (and a **Draft fix**
  button on description-fixable findings with no live proposal), plus a collapsed
  **Dismissed (n)** section with **Restore**. The tab label carries a live
  open-count badge. See [Findings lifecycle](#findings-lifecycle).
- **Proposals** (`#proposals`) — pending proposals with a strikethrough
  current-vs-proposed diff and per-item approve / reject, plus the on-demand
  dry-run drafter (draft a description, then promote it to a proposal). The tab
  label carries a live pending-count badge.
- **Changes** (`#changes`) — one table of every applied change merged with its
  impact: the helped / hurt / neutral verdict chip and the revert control sit
  together, newest first.
- **Analytics** (`#analytics`) — hand-rolled inline-SVG charts over
  `/analytics/summary`: GSC clicks/impressions lines with a tick at each change,
  stacked AI-traffic bars with a top-bots list, a citations grid, and an
  open-findings-over-time area (the GSC panel is hidden where GSC is off).

Approve / reject / revert update the tab badges without a full reload. The
`/analytics/summary` payload (the heaviest read) is fetched lazily the first time
Changes or Analytics is opened and cached for the session, so the initial load
stays light and switching tabs never refetches. Trigger a pipeline run from the
header at any time. It's the fastest way to clear the daily batch — open the URL,
review, tap approve.

## MCP control surface

The same actions are exposed as a **stateless MCP server** at `/mcp` (Streamable
HTTP: single JSON responses, 202 for notifications, 405 on GET, Origin-validated,
no SSE/sessions, zero dependencies). Connect from Claude Code:

```sh
claude mcp add --transport http seo-agent https://<worker-host>/mcp \
  --header "Authorization: Bearer <AGENT_TOKEN>"
```

Any Claude session can then drive the agent conversationally — "what did the SEO
agent find overnight?", "approve proposal 7", "draft me three alternatives for
/press", "which AI bots crawled us this week?", "did change 12 help or hurt?" —
via the 18 tools: `seo_status`, `run_pipeline`, `list_findings`, `dismiss_finding`,
`restore_finding`, `list_proposals`, `approve_proposal`, `reject_proposal`,
`create_proposal`, `dry_run_draft`, `list_changes`, `revert_change`,
`list_overrides`, `list_crawler_hits`, `list_citations`, `run_citation_check`,
`get_analytics`, `get_change_impact`.

**Embedding it.** `handleMcp(request, deps, ctx, options?)` is exported from the
library entry point, so a host can mount the same server per tenant with its own
`AgentDeps`. `options.allowTools` restricts the tool set: a filtered-out tool is
absent from `tools/list` and answers `tools/call` exactly as an unknown tool
does. Read the set from the exported table rather than hard-coding names —
`MCP_TOOLS` (`{name, description, access}` per tool) with `READ_ONLY_TOOLS` and
`WRITE_TOOLS` derived from it — so a release that adds a tool cannot silently
widen a grant you already handed out. Omitting `options` is today's behavior,
unchanged. Note that "read-only" means *mutates nothing*, not *free*:
`dry_run_draft` still spends model quota per call.

## Control API

All endpoints require `Authorization: Bearer <AGENT_TOKEN>` (the MCP endpoint too).

| Endpoint | What it does |
| --- | --- |
| `GET /status` | Last run, open findings by severity, proposals by status, change counts, GSC freshness |
| `POST /run` | Run the full pipeline now |
| `GET /findings?status=open` | Findings (default open; also `resolved` / `dismissed`), each with `remediation` + `draftable` |
| `POST /findings/:id/dismiss` | Mute an open finding (leaves the open list; future crawls won't re-open it) |
| `POST /findings/:id/restore` | Un-mute a dismissed finding (re-opens on the next crawl if still triggering) |
| `POST /findings/:id/draft` | Enqueue an AI draft for a description-fixable finding with no live proposal |
| `GET /proposals?status=proposed` | Proposals (default awaiting review) |
| `POST /proposals` `{"path", "value", "field"?, "rationale"?}` | Create a manual proposal (e.g. promote a dry-run winner); same validation and approval gate |
| `POST /proposals/:id/approve` | Apply to the live site via KV override (journaled) |
| `POST /proposals/:id/reject` | Reject a proposal |
| `POST /proposals/dry-run` `{"path": "/x"}` | Draft for one page; returns raw model output + validation verdicts; persists nothing |
| `GET /changes` | The apply/revert journal |
| `POST /changes/:id/revert` | Remove an override; the site falls back to its baked value; retires the source proposal |
| `GET /overrides` | Current live override state from KV |
| `GET /aeo/hits?days=7` | AI-traffic telemetry: crawler fetches, AI referrals, search referrals, markdown-lane responses |
| `GET /aeo/citations` | Citation-probe results (engine × query: cited, rank, cited URL), newest first |
| `POST /aeo/citations/run` | Probe all configured engines with every citation query now |
| `GET /analytics/summary` | Metrics over time + per-change verdicts (see [Analytics](#analytics)) |
| `GET /analytics/page?path=/x` | One page: GSC series, its changes + impact rows, AI-hit counts |
| `GET /analytics/impact` | Every change-impact row joined with its change |

## Configuration

All vars live in `wrangler.jsonc`; secrets are set with `wrangler secret put`. Only
`SITE_URL` and the `AGENT_TOKEN` secret are required — everything else has a sensible
default or is optional. See `wrangler.example.jsonc` for the annotated template.

| Var / secret | Required | Meaning |
| --- | --- | --- |
| `SITE_URL` (var) | ✓ | Origin to crawl and manage |
| `ORIGIN_FETCH_BASE` (var) | | **Origin reads only.** Where to fetch the site's own bytes when that is not `SITE_URL` — e.g. the origin host of a site sitting behind a proxy that cannot be reached from inside the Worker. It never appears in an emitted URL (canonicals, sitemap `<loc>`s, the `Sitemap:` line): those stay on `SITE_URL`. Leave unset unless you know you need it |
| `AGENT_TOKEN` (secret) | ✓ | Bearer token gating the API, MCP endpoint, and dashboard |
| `SITE_NAME` (var) | | Brand/site name for the AI prompt (defaults to the hostname) |
| `SITE_DESCRIPTION` (var) | | One clause describing the site, woven into the drafting prompt |
| `DRAFTING_GUIDANCE` (var) | | House style, woven into the drafting prompt after the description. Write it in positive form ("Refer to the company as Acme") |
| `BANNED_TERMS` (var) | | Words a draft must never contain (JSON array or comma-separated). Checked *after* generation, case-insensitively on word boundaries; a hit invalidates the draft and the model is asked once to redo it. Also 409s a generated llms.txt whose page content contains one |
| `AI_MODEL` (var) | | Workers AI text model for proposals |
| `AUTO_APPLY_FIELDS` (var) | | Fields that may apply without approval; empty = approval required |
| `MAX_PROPOSALS_PER_RUN` (var) | | Cap on AI drafts per run |
| `TITLE_BRAND_SUFFIX` (var) | | Brand suffix appended to every approved title on the way into KV, so the stored override *is* the full served value. The proposal row keeps the unsuffixed core (what you reviewed), so re-approving after you change this picks up the new suffix. `""` disables the suffix rules |
| `SHELL_TITLE` (var) | | Your SPA shell's static `<title>`; `""` disables the injection-regression check |
| `ARTICLE_PATH_PREFIX` (var) | | Content detail-page prefix (e.g. `/articles/`); enables the Article-JSON-LD check + enrichment |
| `ARTICLE_API_TEMPLATE` (var) | | JSON endpoint with `{slug}` returning `{excerpt?, content?}` for richer drafting |
| `AEO_CHECKS` (var) | | AEO/GEO checks (llms.txt, robots AI policy, AI-UA sampling); on by default, `"false"` disables |
| `AEO_BOT_UA` (var) | | User agent for the AI deliverability sample; empty = a GPTBot UA |
| `GSC_PROPERTY` (var) | | Search Console property id (`sc-domain:…` or URL) |
| `GSC_SERVICE_ACCOUNT_JSON` (secret) | | Google service-account key; GSC sensing is dormant without it |
| `CITATION_QUERIES` (var) | | Queries for the citation probes (JSON array or `\|`-separated); empty = probes off |
| `CITATION_CRON_DAY` (var) | | UTC weekday (0–6) the weekly probes run on; default `1` (Monday) |
| `GEMINI_API_KEY` (secret) | | Citation probes via Gemini Google-Search grounding — the free-tier default engine |
| `PERPLEXITY_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` (secrets) | | Optional additional citation engines (each ~$1–2/mo at weekly cadence) |

## Safety model

- **Approval-gated by default** — the agent proposes; a human (or an explicitly
  configured auto-apply field) disposes.
- **Journaled** — every apply and revert lands in `changes` with old/new values.
- **Reversible** — one call restores the baked value; the source proposal is retired
  so the page becomes proposable again.
- **Fail-open injector contract** — a broken agent or KV can never take the site down.
- **Validated AI output** — length/sentence rules enforced post-generation; invalid
  drafts are dropped, never shipped.

## Operating notes

- Schedule the cron just after your content goes live (the default is 06:17 UTC, chosen
  for a site whose content publishes at UTC midnight). Cron times are UTC.
- Worker deploys propagate over ~1–2 minutes; immediately after `npm run deploy`, requests
  can hit the previous version. Poll before diagnosing.
- Upgrading an existing install: re-run `npm run db:init` after pulling a new version. It's
  idempotent (every table is `CREATE TABLE IF NOT EXISTS`) and adds any tables a newer
  version introduced (e.g. `aeo_hits`, `citations`), so `/status` doesn't error on a
  database that predates them. It does NOT add COLUMNS to a table you already have —
  v1.27.0 adds `page_snapshots.text` and `page_snapshots.word_count` (the body text a
  plain, JS-free fetch delivers, which is what AI crawlers read), so run the two
  `ALTER TABLE` commands noted beside that table in `schema.sql` once. Both are
  nullable: existing rows read NULL and no existing query changes behaviour.
- Reasoning models (e.g. GLM-4.7-Flash) spend tokens thinking before answering — keep
  `max_tokens` generous (the code uses 2048) or `content` comes back empty.
- Cost at 150 URLs/day: ~150 subrequests + ≤8 small AI drafts — effectively pennies
  per month on Workers paid.

## Use as a library

The Worker in `src/index.ts` is one consumer of this codebase, not the only one.
`src/lib.ts` is the public entry point: a re-exports-only module carrying the site
profile (`SiteConfig`), the dependency object (`AgentDeps`), the pipeline, and every
listing/lifecycle function behind the API, MCP and dashboard. Nothing in it touches
the Worker `Env` — you hand it your own D1, KV, Queue and Workers AI handles — so a
host application (e.g. a multi-tenant control plane) can drive the agent per site
with a profile loaded from a database row instead of from `wrangler.jsonc` vars.

There's no build step and no npm publish: consume it as a git dependency pinned to a
tag, and import the TypeScript source from the package root — which resolves to
`src/lib.ts`. (`seo-agent/lib` is the same module under an explicit name, and
`seo-agent/worker` exposes the Worker entry point for the rare host that wants it.)

```jsonc
// your package.json
"dependencies": { "seo-agent": "github:citeworthyio/seo-agent#v1.9.0" }
```

```ts
import { resolveSiteConfig, claimRun, runPipeline, type AgentDeps } from 'seo-agent';

const config = resolveSiteConfig({ SITE_URL: 'https://example.com', SITE_NAME: 'Example', AI_MODEL: '@cf/meta/llama-3.1-8b-instruct' });
const deps: AgentDeps = {
  db: env.TENANT_DB,          // D1Database
  overrides: env.TENANT_KV,   // KVNamespace
  draftQueue: env.DRAFT_QUEUE, // Queue<DraftJob>
  ai: env.AI,                 // Workers AI
  config,
  secrets: { gscServiceAccountJson: env.GSC_SERVICE_ACCOUNT_JSON },
};
const runId = await claimRun(deps);          // null when a run is already in flight
if (runId !== null) await runPipeline(deps, runId);
```

**Stability promise.** The surface exported from `src/lib.ts` is semver-gated: it
changes only on a minor or major version, and the tag you pin is immutable. Anything
not exported there is internal and can change in any release — don't deep-import.
Pipeline behavior lands in this repo first and is exercised by its test suite; a
consuming host upgrades by moving its pin, deliberately.
