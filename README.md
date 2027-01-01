# oxfordra.net

**Source for [oxfordra.net](https://oxfordra.net), the public website of Oxford Realty Advisors, a private family-office investor in shallow-bay industrial and flex real estate.**

[![CI](https://github.com/ZeOoba/Website/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeOoba/Website/actions/workflows/ci.yml)
[![Live CSP](https://github.com/ZeOoba/Website/actions/workflows/live-csp.yml/badge.svg)](https://github.com/ZeOoba/Website/actions/workflows/live-csp.yml)
[![Lighthouse](https://github.com/ZeOoba/Website/actions/workflows/lighthouse.yml/badge.svg)](https://github.com/ZeOoba/Website/actions/workflows/lighthouse.yml)
[![Mutation tests](https://github.com/ZeOoba/Website/actions/workflows/mutation.yml/badge.svg)](https://github.com/ZeOoba/Website/actions/workflows/mutation.yml)

> [!WARNING]
> **Merging to `main` deploys production.** Netlify builds and publishes `main` automatically, so a merge is a production deploy and needs the site owner's explicit approval. No GitHub workflow in this repo deploys anything. Open a PR and use its deploy preview.

> [!IMPORTANT]
> **This repository is public.** Treat every commit, branch name, PR and log line as published. Never commit secrets, confidential deal terms or internal scoring values.

## Contents

- [At a glance](#at-a-glance)
- [Architecture](#architecture)
- [How it works](#how-it-works): [build](#build-pipeline) · [chat](#chat-assistant) · [forms](#forms) · [broker OM intake](#broker-om-intake)
- [Page inventory](#page-inventory)
- [Data-driven pages](#data-driven-pages)
- [Functions and edge functions](#functions-and-edge-functions)
- [Repository layout](#repository-layout)
- [Local development](#local-development)
- [npm scripts](#npm-scripts)
- [Testing and CI](#testing-and-ci)
- [Deployment](#deployment)
- [Security](#security)
- [Checklists](#checklists)
- [Further documentation](#further-documentation)

## At a glance

| | |
|---|---|
| **What it is** | A static, multi-page HTML/CSS/JS site with a small server side. No framework and no page compiler |
| **Audiences** | Tenants and prospects · brokers and building owners · general diligence on the firm |
| **Hosting** | Netlify: CDN, Functions, Edge Functions, Forms and Blobs |
| **What ships** | Only `dist/`, assembled from an allowlist by `scripts/build-dist.mjs` |
| **Server side** | Chat assistant, form notifications, broker offering-memorandum (OM) intake and scoring |
| **Data** | No database. Netlify Blobs and Netlify Forms hold all state |
| **Runtime** | Node.js 20 |
| **Pre-merge gate** | `npm run verify`, the same command CI runs |

## Architecture

```mermaid
flowchart TB
  MERGE(["Merge to main"]):::actor
  VISITOR(["Visitor"]):::actor
  BUILD{"Netlify build<br/>drift, CSP, leak gates"}:::gate
  CDN["Static site<br/>dist/ on the CDN"]:::code
  EDGE["Edge Functions<br/>chat, forms-guard"]:::code
  FN["Functions<br/>leads, notices, broker OMs"]:::code
  FORMS[("Netlify Forms<br/>submissions")]:::store
  BLOBS[("Netlify Blobs<br/>scores, limits")]:::store
  ANTH["Anthropic API"]:::ext
  GRAPH["Microsoft Graph<br/>mail, SharePoint"]:::ext

  MERGE --> BUILD
  BUILD -->|"publish"| CDN
  VISITOR -->|"pages"| CDN
  VISITOR -->|"chat, form posts"| EDGE
  VISITOR -->|"leads, OM details"| FN
  VISITOR -->|"OM file"| GRAPH
  EDGE -->|"allowed posts"| FORMS
  FORMS <-->|"webhooks, rows"| FN
  EDGE --> BLOBS
  EDGE --> ANTH
  FN --> BLOBS
  FN --> ANTH
  FN --> GRAPH

  classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
  classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
  classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
  classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
  classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
```

**Colour key:** purple trigger · blue code · green data · grey external · amber check. Later diagrams add red for blocked.

<!-- diagram-verified: 2026-12-22 -->

Pages are plain HTML served from the CDN. Netlify deploys the functions and edge functions from `netlify/` in the same build. Durable state is Netlify Blobs (broker score results, rate-limit and daily-cap counters, replay markers, the chat limiter, alert throttles and spam-watch bookkeeping) plus Netlify Forms, which also serves as the failure log through the `pipeline-failures` form.

Server-side outbound calls go to Microsoft Graph, the Anthropic API, Google reCAPTCHA siteverify, the Netlify API (spam lists), and the site's own Forms and function URLs. In the browser, analytics load through Partytown under Google Consent Mode v2 (storage denied by default, granted only on cookie-banner Accept). The two map pages, `available-space.html` and `portfolio.html`, load Leaflet 1.9.4 from `unpkg.com` with OpenStreetMap tiles.

## How it works

### Build pipeline

```mermaid
flowchart TB
  DATA[("data/*.json")]:::store
  GEN["Generated pages<br/>committed to git"]:::code
  DRIFT{"Drift gates<br/>pages match JSON?"}:::gate
  FACTS[("meta.md<br/>and site pages")]:::store
  KB["build-kb.mjs<br/>chat knowledge base"]:::code
  DIST["build-dist.mjs<br/>copy allowlist, stamp assets"]:::code
  CHECK{"Files classified,<br/>CSP hashes current?"}:::gate
  LEAK{"Leak gate<br/>confidential terms?"}:::gate
  PUB[("dist/ published")]:::store
  FAIL["Build fails<br/>nothing is published"]:::stop

  DATA -->|"generators, run by hand"| GEN
  GEN --> DRIFT
  DRIFT -->|"yes"| KB
  FACTS --> KB
  KB --> DIST
  DIST --> CHECK
  CHECK -->|"yes"| LEAK
  LEAK -->|"none"| PUB
  DRIFT -->|"no"| FAIL
  CHECK -->|"no"| FAIL
  LEAK -->|"hit"| FAIL

  classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
  classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
  classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
  classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
```

<!-- diagram-verified: 2026-12-22 -->

`netlify.toml` sets `command = "npm run build && node --test tests/site/leak-gate.test.mjs"`, `publish = "dist"` and `NODE_VERSION = "20"`. Every Netlify build, previews included, therefore runs the same drift gates, knowledge-base build, `dist/` assembly and leak gate as CI.

`scripts/build-dist.mjs` is the boundary between public content and internal tooling. Every root entry must be listed in `SITE_FILES` or `SITE_DIRS` (publish) or `EXPECTED_EXCLUSIONS` (keep private); an unclassified entry fails the build. After copying, it checks that:

- no excluded or banned path reached `dist/`;
- every allowlisted and required file is present, and the root HTML page count is above its floor;
- every same-site `.css`/`.js` reference is stamped `?v=<content hash>` (the vendored Partytown bundle keeps its release number);
- the inline-script hashes in `_headers` match the pages being published.

If any of these checks fails, the script deletes `dist/`. Dot-files and `*.test.js` files never ship, at any depth.

### Chat assistant

```mermaid
sequenceDiagram
  participant W as Chat widget
  participant E as chat.ts (edge)
  participant B as Netlify Blobs
  participant A as Anthropic API

  W->>E: POST /api/chat
  E->>B: Check per-IP limit
  alt Over the limit
    E-->>W: 429, retry later
  else Allowed
    E->>A: Prompt, knowledge base, messages
    A-->>E: Token stream
    E-->>W: Reply as SSE
  end
```

<!-- diagram-verified: 2026-12-22 -->

`chat.ts` applies an in-memory limit and then a Blobs-backed one, validates the messages, and streams the answer back. The system prompt and knowledge base are sent as one prompt-cached block.

When a visitor leaves contact details, the widget posts them to a separate function, `chat-lead`, which stores a row in the `chat-lead` Netlify form. If that write fails, it emails the lead through Microsoft Graph and logs a `pipeline-failures` row. A valid lead gets a storage error only if both the write and the email fail; a rate-limited or invalid submission also shows an error.

### Forms

```mermaid
flowchart TB
  V(["Visitor submits a form"]):::actor
  GUARD{"forms-guard<br/>unsigned internal form?"}:::gate
  DENY["403 refused"]:::stop
  FORMS[("Netlify Forms")]:::store
  SPAM{"Netlify<br/>spam filter"}:::gate
  WATCH["Spam watch<br/>two scheduled functions"]:::code
  SIG{"Notify function<br/>signature valid?"}:::gate
  REJECT["401 refused<br/>alert if it looks real"]:::stop
  DOCS{"Documents accepted<br/>and filed, if any?"}:::gate
  LOGGED["No notice sent<br/>failure row logged"]:::stop
  NATIVE["Netlify UI<br/>notifications"]:::ext
  SEND["Send the notice"]:::code
  GRAPH["Microsoft Graph<br/>mail, SharePoint"]:::ext

  V --> GUARD
  GUARD -->|"yes"| DENY
  GUARD -->|"no"| FORMS
  FORMS --> SPAM
  SPAM -->|"held"| WATCH
  SPAM -->|"clean: four forms"| SIG
  SPAM -->|"clean: other forms"| NATIVE
  SIG -->|"no"| REJECT
  SIG -->|"yes"| DOCS
  DOCS -->|"yes"| SEND
  DOCS -->|"no"| LOGGED
  WATCH --> GRAPH
  SEND --> GRAPH

  classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
  classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
  classDef store fill:#1a7f64,stroke:#2ea98a,color:#ffffff
  classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
  classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
  classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
```

<!-- diagram-verified: 2026-12-22 -->

`forms-guard.mjs` protects two function-only forms, `broker-network-ledger` and `pipeline-failures`: the site's functions sign their POSTs to these forms, and the guard rejects unsigned ones. Public forms are not affected.

Four forms have a notify function in this repo: contact, checklist download, owner submission and lease application. The lease application also has its uploaded documents checked and filed to SharePoint. If a document is rejected or filing fails, that function sends no notice email and logs a `pipeline-failures` row instead. Other forms rely on notifications configured in the Netlify UI. A submission held as spam triggers no notification at all, which is why the two scheduled spam-watch functions exist.

### Broker OM intake

```mermaid
sequenceDiagram
  participant B as Browser
  participant U as upload-session
  participant F as finalize
  participant G as score-*
  participant S as SharePoint

  B->>U: File details, reCAPTCHA
  U->>S: Create upload session
  U-->>B: Upload URL, intake token
  B->>S: PUT the file in chunks
  B->>F: Intake token, contact details
  F->>S: Check size and file type
  Note over F: Log and email<br/>the submission
  F->>G: Start, if within limits
  F-->>B: Status token
  G->>S: Download the OM
  Note over G: Extract, score,<br/>save to Blobs
  loop Until ready or timed out
    B->>G: Poll with status token
    G-->>B: Pending, ready or unavailable
  end
```

<!-- diagram-verified: 2026-12-22 -->

The file goes straight from the browser to SharePoint, so the large binary never passes through Netlify on upload. `broker-finalize` re-checks the stored file, refuses a size mismatch, tries to quarantine a disallowed or oversized file, and uses a replay guard on intake tokens. Function names in the diagram drop their `broker-` prefix, and `score-*` stands for two functions: `broker-score-background` does the work and `broker-score-status` answers the polling.

Scoring is best effort. Term extraction uses the Anthropic API, and a finished score is saved to Blobs, emailed to the team and logged to the ledger form. A failed or skipped score never blocks the submission itself.

## Page inventory

<details>
<summary>Published pages and what each is for</summary>

| Path | Purpose |
|---|---|
| `index.html` | Home: firm overview, investment criteria, featured acquisitions |
| `about.html` | Firm history, leadership, strategy |
| `portfolio.html` | Portfolio grid, map, market mix and JSON-LD (generated from `data/portfolio.json`) |
| `properties/*.html` | One detail page per property (generated by `scripts/build-portfolio.mjs`) |
| `track-record.html` | Case studies |
| `what-we-see.html` | How Oxford sees small industrial |
| `available-space.html` | Current availability with map, filters and inquiry form (cards and JSON-LD generated from `data/listings.json`) |
| `tenant-resources.html` | Tenant and prospect resources, leasing-inquiry form |
| `tenant-application.html`, `application-received.html` | Lease application and confirmation (both `noindex`) |
| `for-brokers.html` | Deal submission and broker OM upload |
| `sell-your-building.html` | Direct-to-owner sale process and seller FAQ |
| `resources/` | Seller guides: index plus 1031 exchange, valuation, sale-document checklist, selling without a broker |
| `markets/` | Markets index, Columbus OH, Maryland |
| `contact.html` | Contact details and form |
| `privacy.html`, `terms.html` | Privacy policy and terms of use |
| `404.html` | Not-found page for every unmatched path (`_redirects`) |
| `broker-intake-form.html`, `broker-ledger-form.html`, `chat-lead-form.html`, `pipeline-failures-form.html` | Hidden Netlify Forms declarations: published so Netlify registers the forms, `noindex`, not linked |

</details>

Also published: `assets/` (chat widget, vendored Partytown), `images/`, `fonts/` (self-hosted WOFF2), the two root PDFs, `sitemap.xml`, `robots.txt`, `llms.txt`, `manifest.json` and favicons.

`_redirects` carries:

- 301s from the site's earlier Squarespace and Wix URLs. Do not remove one without confirming the old path is no longer indexed;
- a forced 301 from the `.html` path of every sitemap page, and of the two application pages, to its extensionless URL;
- a 302 for `/owners`, a UTM-tagged direct-mail link;
- rewrites from `/api/broker-*` to the matching function, and the `404.html` catch-all.

## Data-driven pages

| Source | Regenerate with | Writes |
|---|---|---|
| `data/listings.json` | `npm run build:listings` | The `LISTINGS` block in `listings.js`; the static cards and `ItemList` JSON-LD in `available-space.html`; the availability badges in `portfolio.html`; the `listings.js` version stamp; `<lastmod>` in `sitemap.xml` |
| `data/portfolio.json` | `node scripts/build-portfolio.mjs` | The marked blocks in `portfolio.html`; every `properties/*.html` page; `<lastmod>` in `sitemap.xml` for pages that changed |

The output is committed, so a PR diff shows exactly what will ship. Both generators run with `--check` inside `npm run build`, so a hand edit or a forgotten regeneration fails CI and the Netlify build. Validation rejects missing fields, coordinates with fewer than 4 decimals or outside the stated state, and unknown rate types. A property page the data no longer generates fails the build instead of being deleted.

Supporting tools:

- `scripts/geocode-listing.mjs`: US Census geocoder lookup for a new listing. Confirm the pin against parcel or aerial data.
- `scripts/sync-listings.mjs`: reconciles two agreeing LoopNet reads, supplied as JSON by an external scheduled task, against `data/listings.json`. The outcome is noop, apply or alert (fail closed). It alerts instead of applying when LoopNet shows a suite we took off the site, groups space differently from the site, or differs on a suite with a 3D tour. When you take a suite off the site, add it to `RETIRED` in that script. Changes reach the site only when the resulting PR merges.
- Listing inquiry links keep a `mailto:` fallback. With JS they open a form that posts the `listing-inquiry` Netlify form, whose fields are declared in the hidden form in `available-space.html`. Change both together.

## Functions and edge functions

<details>
<summary>Every function, its trigger and its job</summary>

| Source (under `netlify/`) | Route or trigger | Purpose |
|---|---|---|
| `edge-functions/chat.ts` | `POST /api/chat` | Streams the assistant reply as SSE from the Anthropic Messages API |
| `edge-functions/forms-guard.mjs` | Every `POST` except `/.netlify/*`, `/api/chat` and `/api/broker-*` | Returns 403 for unsigned POSTs to the internal forms; also refuses oversized and encoded bodies it cannot scan |
| `functions/chat-lead.js` | `/.netlify/functions/chat-lead` | Writes chat leads to the `chat-lead` form; falls back to Graph email plus a `pipeline-failures` row |
| `functions/broker-upload-session.js` | `/api/broker-upload-session` | Per-IP limit, honeypot, file checks, reCAPTCHA; logs the intake, mints a SharePoint upload session and a signed intake token |
| `functions/broker-finalize.mjs` | `/api/broker-finalize` | Verifies the token and the stored file, logs and emails the submission, then starts scoring subject to a per-IP limit and a global daily cap |
| `functions/broker-score-background.mjs` | Background function, called by `broker-finalize` | Reads the OM (PDF, xlsx, xls, docx), extracts deal terms with the LLM, scores them against the buy-box, stores, emails and logs the result |
| `functions/broker-score-status.mjs` | `/api/broker-score-status` | Polled by `broker-upload.js` for the score result |
| `functions/contact-notify.js`, `checklist-notify.js`, `owner-lead-notify.js`, `tenant-application-processor.js` | `submission_created` URL hooks set in the Netlify UI | Verify the webhook signature, gate on `form_name`, notify via Graph. The application processor also files uploads to SharePoint |
| `functions/signature-alert.mjs` | Called by the notify functions | Throttled alert (at most one per UTC hour) when a plausible webhook signature is rejected |
| `functions/spam-application-alert.mjs` | Scheduled, every 15 minutes | Emails the team when Netlify's spam filter holds a lease application |
| `functions/spam-lead-digest.mjs` | Scheduled, 12:00 UTC with retries at 13:00 and 14:00 | One daily email listing what the spam filter held on the contact, leasing, listing, seller, chat, checklist and broker intake forms; sends nothing when nothing is held |

</details>

Scheduled functions run on the published deploy only. In a preview, use "Run now" on the function's Netlify page.

Functions that use Netlify Blobs are V2 ESM (`.mjs`) and must not export `handler`; `tests/functions/broker-v2-runtime-contract.test.js` and `esm-cjs-bundling-contract.test.js` enforce it. The default Anthropic model id lives in one place, `netlify/functions/_shared/models.json`.

## Repository layout

```text
.
├── *.html, *.css, *.js        Public pages, shared styles and client scripts
├── assets/ images/ fonts/     Static assets
├── markets/ resources/        Market pages and seller guides
├── properties/                GENERATED property pages; do not hand-edit
├── data/                      listings.json and portfolio.json, sources for generated pages
├── netlify/
│   ├── functions/             Netlify Functions (CommonJS .js and V2 ESM .mjs)
│   │   └── _shared/           Graph auth/mail/files, reCAPTCHA, validation and tokens,
│   │                          Forms posting, spam watch, broker extraction and scoring
│   └── edge-functions/        chat.ts (/api/chat) and forms-guard.mjs
├── scripts/                   Build, generators, CSP tooling, test runners, PDF builders,
│                              deploy guard, pre-push confidentiality gate, meta.md
├── tests/
│   ├── functions/             Unit tests for functions and _shared helpers
│   ├── listings/ portfolio/   Generator and content-rule tests
│   ├── client/ scripts/       Client retry logic and tooling tests
│   ├── site/                  Build-output and browser tests (CSP, SEO, forms, a11y, UI)
│   └── mutation/              Mutation harness for the site checks
├── evals/                     Chat assistant eval fixtures and reviewed results
├── docs/                      Leak gate design, broker scoring runtime config
├── .github/workflows/         ci, lighthouse, live-csp, mutation
├── _headers  _redirects       Netlify headers (CSP, caching) and redirects: the source of truth
├── netlify.toml               Build command, publish dir, functions dir, edge route
└── dist/                      Build output (gitignored)
```

`README.md`, `CLAUDE.md`, `package*.json`, `data/`, `docs/`, `evals/`, `netlify/`, `scripts/` and `tests/` are all in `EXPECTED_EXCLUSIONS` and never reach `dist/`.

## Local development

### Prerequisites

| Tool | Version | Why |
|---|---|---|
| Node.js | 20 | Matches `NODE_VERSION` in `netlify.toml` and CI |
| npm | bundled with Node | `npm ci` against the committed lockfile |
| Playwright Chromium | via `npx playwright install chromium` | CSP, accessibility and UI tests run in a real browser |
| Python | 3.8+ | Pre-push confidentiality gate and its tests |

### Setup

```bash
npm ci                              # installs deps; postinstall wraps netlify-cli with the deploy guard
npx playwright install chromium     # one-time browser for test:site
python scripts/install_prepush_hook.py   # one-time per clone, from an up-to-date main; needs the machine-local roster, without which every push is blocked
npm run build                       # drift gates + knowledge base + dist/
npm run serve                       # serve dist/ on http://localhost:8788 with _headers applied
```

Use `npm run serve` for manual browser checks, not a generic static server: it applies `_headers`, so CSP problems show up locally. It does not emulate `_redirects`; check those on a deploy preview. Run `npm run build` once before `netlify dev`, because `chat.ts` imports the generated, gitignored `netlify/edge-functions/knowledge-base.json`.

### Environment variables

Set these in the Netlify site environment. Names only; values are never committed (`.env*` is gitignored).

<details>
<summary>Variable names and what uses them</summary>

| Variable | Used by |
|---|---|
| `ANTHROPIC_API_KEY` | `/api/chat` and broker term extraction |
| `CHAT_MODEL`, `BROKER_SCORE_MODEL` | Optional model overrides |
| `CHAT_RATE_LIMIT_PER_10MIN` | Optional `/api/chat` per-IP limit (default 30) |
| `BROKER_UPLOAD_RATE_LIMIT_PER_10MIN` | Optional `broker-upload-session` per-IP limit (default 10) |
| `GRAPH_TENANT_ID`, `GRAPH_CLIENT_ID`, `GRAPH_CLIENT_SECRET`, `GRAPH_DRIVE_ID`, `GRAPH_SEND_FROM` | Microsoft Graph mail and SharePoint access |
| `RECAPTCHA_SECRET_KEY` | Server-side reCAPTCHA verification (broker upload) |
| `NETLIFY_WEBHOOK_SECRET` | Signature check on the `submission_created` notify webhooks |
| `INTAKE_TOKEN_SECRET` | HMAC for broker intake tokens and signature alerts |
| `FORMS_INTERNAL_SECRET` | Internal-forms HMAC header |
| `FORMS_SPAM_READ_TOKEN` | Netlify personal access token for the two spam-watch functions |
| `CHAT_LEAD_FORMS_TIMEOUT_MS`, `CHAT_LEAD_GRAPH_TIMEOUT_MS`, `CHAT_LEAD_LOG_TIMEOUT_MS` | Optional `chat-lead` timeouts |
| `RCT_BENCHMARK_JSON`, `RCT_BENCHMARK_PIN_KEY` | Broker scoring benchmark table and the key for its HMAC pin (Functions scope). If either is missing or does not match, every score is withheld as `unavailable`. See [`docs/rct-benchmark-config.md`](docs/rct-benchmark-config.md) |
| `LEAK_GATE_KEY` | Only when `scripts/leak-gate-hashes.json` is generated in keyed mode (GitHub secret and Netlify build env). See [`docs/leak-gate.md`](docs/leak-gate.md) |

</details>

## npm scripts

| Script | What it does |
|---|---|
| `npm run build` | `build-listings --check` → `build-portfolio --check` → `build-kb` → `build-dist` |
| `npm run build:listings` | Regenerate the listing outputs from `data/listings.json` |
| `npm run serve` | Serve `dist/` on port 8788 with `_headers` applied |
| `npm run verify` | Full gate: `build` → `test:leak-gate` → `verify:jsonld` → `test:unit` → `test:site` → `test:shim` → `test:functions` (alias: `npm test`) |
| `npm run test:mutation` | Mutation harness (not part of `verify`) |
| `npm run leak-gate:hashes` | Regenerate the salted-hash denylist from the local roster (local only) |
| `npm run eval:chat -- --base=<url>` | Chat eval suite against a deployed origin (spends model tokens) |

The individual `verify` stages are described under [Testing and CI](#testing-and-ci).

<details>
<summary>Other entry points</summary>

| Command | What it does |
|---|---|
| `node scripts/build-portfolio.mjs` | Regenerate the portfolio and property pages |
| `node scripts/csp-hashes.mjs --write` / `--check` | Rewrite or check the inline-script hashes in `_headers` |
| `node scripts/verify-live-csp.mjs [url]` | Check the CSP a deployment actually serves |
| `node scripts/check-form-hooks.mjs` | Audit the Netlify form-notification hooks (read-only; needs a netlify CLI login) |
| `node scripts/geocode-listing.mjs "<address>"` | Look up coordinates for a new listing |
| `node scripts/sync-listings.mjs <scraped.json>` | Report listing changes; add `--write` to apply them |
| `scripts/overview-pdf/`, `scripts/checklist-pdf/` | Builders for the two published PDFs |

</details>

## Testing and CI

```mermaid
flowchart TB
  PR(["Pull request"]):::actor
  CI{"CI: Build and verify<br/>required"}:::gate
  LH["Lighthouse<br/>informational"]:::code
  MUT["Mutation tests<br/>if checks changed"]:::code
  PREV["Deploy preview<br/>Netlify"]:::ext
  NET{"Netlify checks<br/>required"}:::gate
  FIX["Merge blocked"]:::stop
  OK{"Owner approves?<br/>(policy)"}:::gate
  MERGE["Merge to main<br/>production build"]:::ext
  LIVE["Live site"]:::ext
  CSP{"Live CSP check<br/>daily or by hand"}:::gate

  PR --> CI
  PR --> LH
  PR --> MUT
  PR --> PREV
  CI -->|"fail"| FIX
  CI -->|"pass"| OK
  LH -.-> OK
  MUT -.-> OK
  PREV --> NET
  NET -->|"fail"| FIX
  NET -->|"pass"| OK
  PREV -.->|"review"| OK
  OK -->|"yes"| MERGE
  MERGE --> LIVE
  CSP -->|"reads"| LIVE

  classDef actor fill:#6e40c9,stroke:#8957e5,color:#ffffff
  classDef code fill:#1f5fa8,stroke:#388bfd,color:#ffffff
  classDef ext fill:#57606a,stroke:#8b949e,color:#ffffff
  classDef gate fill:#9a5b00,stroke:#d29922,color:#ffffff
  classDef stop fill:#b62324,stroke:#f85149,color:#ffffff
```

<!-- diagram-verified: 2026-12-22 -->

`npm run verify` is the pre-merge gate. The `Build & verify` job runs it on every same-repo pull request and every push to `main`, after the Python tests for the pre-push gate and its installer. A red `verify` step reproduces locally with the same command. GitHub requires `Build & verify` and three Netlify checks (header rules, pages changed, redirect rules), on a branch that is up to date with `main`. Lighthouse, mutation tests and reviewing the preview are advisory, and owner approval is a policy, not a GitHub setting.

### Verify stages

| Stage | Proves |
|---|---|
| `build` | Generated pages match their JSON sources; the knowledge base builds; `dist/` assembles with every root entry classified, assets stamped and CSP hashes current |
| `test:leak-gate` | No match for the committed denylist in `dist/`, tracked files, the knowledge base or the PDFs |
| `verify:jsonld` | Every page's structured data parses and key pages still carry it |
| `test:unit` | Function, helper, generator and tooling logic: every `*.test.js` under `tests/` plus two that sit beside their module |
| `test:site` | Built output in headless Chromium with `_headers` applied: CSP, SEO and entity markup, form declarations, consent mode, accessibility, listings and map UI, asset versioning, site integrity |
| `test:shim` | The netlify-cli shim patch and deploy guard |
| `test:functions` | `chat-lead` driven over HTTP through `netlify functions:serve` |

`scripts/run-site-tests.mjs` picks up new `tests/site/*.test.mjs` files automatically, except the four that have their own npm scripts. `tests/scripts/test-classification.test.js` fails if a site test is run by no script or by more than one.

### CI workflows

| Workflow | Trigger | Role |
|---|---|---|
| `ci.yml` (CI) | PR, push to `main`, manual | Required `Build & verify` job; manual `eval-chat` job when given an `eval_base` URL |
| `lighthouse.yml` (Lighthouse) | PR, manual | Informational (`continue-on-error`) budget on home, for-brokers, available-space and sell-your-building |
| `mutation.yml` (Mutation tests) | PRs touching the checks, manual | Breaks a copy of the site per `tests/mutation/cases.mjs` and requires the named check to fail |
| `live-csp.yml` (Live CSP) | Daily, scheduled for 13:17 UTC (GitHub often starts it hours later), successful production `deployment_status`, manual | Confirms the CSP the live site serves allows every inline script it serves |

The `deployment_status` trigger has nothing to fire on today, because GitHub lists no deployments for this repo. Run `node scripts/verify-live-csp.mjs` after a deploy that touches a page or `_headers`.

Runners come from the `CI_RUNNER` repository variable (a JSON label array); unset means GitHub-hosted `ubuntu-24.04`. `eval-chat` always uses the hosted runner. Fork PRs are skipped, so they never run on a self-hosted runner.

### CSP hash workflow

`script-src` allows inline scripts by SHA-256 hash, never `'unsafe-inline'`. **After editing any inline `<script>`:**

```bash
node scripts/csp-hashes.mjs --write   # rewrite the script-src hashes in _headers
node scripts/csp-hashes.mjs --check   # exit 1 if _headers is stale
```

`npm run build` fails, and publishes nothing, when hashes and pages disagree. `<script type="text/partytown">` blocks are hashed too, because Partytown falls back to inline execution. JSON-LD blocks need no hash. Inline event handlers (`onclick=`) and `javascript:` URLs cannot be hashed and fail `tests/site/csp-all-pages.test.mjs`; use `addEventListener`.

`verify-live-csp.mjs` checks the bytes the platform actually serves, which catches post-build HTML rewrites the repo cannot see. It also accepts a deploy-preview URL.

### Lighthouse

`scripts/lighthouse-run.mjs` runs a pinned Lighthouse against the built `dist/`, served with real headers. `scripts/lighthouse-summary.mjs` reports against the budget: LCP ≤ 2.5 s, CLS ≤ 0.1, TBT ≤ 200 ms, every category ≥ 90. Results over budget raise warnings and never fail a PR.

### Chat evals

`scripts/eval-chat.mjs` runs `evals/fixtures.json` against a live `/api/chat` origin and writes `evals/results-*.json`. It is outside `verify` because it spends real tokens. Run it against a deploy preview, locally or via Actions → CI → Run workflow with `eval_base`; with no `--base` it hits production.

- The fixture set is larger than the default chat rate limit, so a full run from one machine records the tail as 429 failures. Split it with `--category`, as the script header shows.
- New result files are gitignored because they transcribe live answers. Review one before force-adding it as a baseline.

### What CI cannot prove

- Netlify Blobs credential injection: `functions:serve` has no real Blobs store. Use a deploy preview.
- Real reCAPTCHA verdicts: Google does not mint tokens for headless localhost. CI only proves the widget's origins are CSP-allowed.
- Form-notification hooks: they live in the Netlify UI. `node scripts/check-form-hooks.mjs` audits them.

## Deployment

| | Preview | Production |
|---|---|---|
| Trigger | Every PR (Netlify deploy preview), or `netlify deploy --build` from a checkout | Merge to `main` (Netlify auto-build), or an authorized CLI production deploy |
| Approval | None | **Explicit approval from the site owner for each deploy** |
| Build | `npm run build` + leak gate, as in `netlify.toml` | Same |
| Follow-up | Review the preview; optionally `node scripts/verify-live-csp.mjs <preview-url>` or the chat eval | `node scripts/verify-live-csp.mjs` by hand; the Live CSP workflow repeats it daily |

- Never run `netlify deploy --dir=.`, because that publishes the repo root, internal tooling included. Deploy with `--build` so `dist/` is rebuilt.
- `_headers` and `_redirects` are the source of truth. Do not duplicate them in `netlify.toml`.
- A Netlify dashboard setting that rewrites HTML (snippet injection, asset optimization) changes inline-script bytes, and the CSP then blocks the script. The Live CSP check catches this.

## Security

**Content Security Policy** (`_headers`, applied to every path):

- `default-src 'self'`; `script-src` lists a hash per distinct inline script plus named third-party sources (Google Tag Manager, reCAPTCHA, the pinned Leaflet file on unpkg, Netlify RUM).
- `style-src` keeps `'unsafe-inline'` on purpose: the markup carries many `style=""` attributes, and CSS injection is a much smaller risk than script injection.
- `connect-src` is limited to the site itself, Google analytics and reCAPTCHA, OpenStreetMap tiles, the firm's SharePoint host (direct OM upload) and Netlify RUM.
- `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'`.

**Other headers:** `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, a `Permissions-Policy` that disables camera, microphone and geolocation, and HSTS with `preload`.

**Caching:** images, fonts, CSS and JS are cached for one year as `immutable`. For CSS and JS that is safe because `build-dist.mjs` content-hashes the URLs. Images and fonts are not hashed, so give a replacement a new file name. HTML is `must-revalidate`, and PDFs are cached for one day.

**Server-side controls:**

- Notify webhooks verify Netlify's signed `x-webhook-signature` with `NETLIFY_WEBHOOK_SECRET`, and reject everything when it is unset.
- Broker intake uses HMAC-signed, expiring, typed tokens, reCAPTCHA, a honeypot, per-IP limits and a Blobs-backed daily cap on paid scoring.
- `/api/chat` validates message shape and size, applies two per-IP limits, bounds the upstream wait, cancels the upstream stream on error, reflects only its own origins in CORS, and redacts the API key from anything it logs.

**Confidentiality gates:**

- `tests/site/leak-gate.test.mjs` scans `dist/`, every tracked file and both PDFs against a salted-hash denylist, and fails CI and every Netlify build on a hit. See [`docs/leak-gate.md`](docs/leak-gate.md).
- `scripts/prepush_confidential_scan.py` is a fail-closed git pre-push hook. It scans commits, diffs, blobs and ref names in a push against the machine-local roster and never prints a term. Install it once per clone with `python scripts/install_prepush_hook.py`, and re-run that after the scanner or its shim changes.

**Deploy guard:** the `postinstall` step (`scripts/patch-netlify-shim.js`) puts `scripts/netlify-guard.js` in front of the local `netlify` command as an authorization check. It is a backstop; the owner-approval rule applies to every deploy route.

## Checklists

### Adding a page

1. Create the HTML (root, or `markets/`, `resources/`). Copy the head, nav, footer and consent-mode script from a sibling page.
2. Root page only: add it to `SITE_FILES` in `scripts/build-dist.mjs`. Directories in `SITE_DIRS` publish automatically.
3. Add a forced 301 from `/<page>.html` to `/<page>` in `_redirects` and a `<loc>` in `sitemap.xml`. `tests/site/seo.test.mjs` keeps these in sync.
4. Add the canonical link, meta description and JSON-LD where the page warrants it.
5. If the page has any new or changed inline `<script>`, run `node scripts/csp-hashes.mjs --write`.
6. If the chat assistant should know the page, add it to the page list in `scripts/build-kb.mjs`. Update `llms.txt` if it belongs in the key-pages list.
7. Run `npm run verify`.

### Adding a root file

Classify it in `scripts/build-dist.mjs`: `SITE_FILES` to publish, or `EXPECTED_EXCLUSIONS` to keep private. An entry in neither list, or in both, fails the build. Dot-prefixed names are always private.

### Adding a form or notify function

- Every lead form needs the hidden `lead-landing` and `lead-referrer` inputs, declared in its Netlify form (`tests/site/lead-source.test.mjs`).
- Netlify drops undeclared fields, so keep the hidden form declaration and the live form in sync.
- Netlify keeps one settings record per form name for the whole site, shared by production and previews, including "requires reCAPTCHA". Preview builds therefore publish the owner form as `owner-submission-intake-preview` (`scripts/preview-owner-form.mjs`), so a preview cannot change the live form.
- A notify function runs only when a form-notification hook in the Netlify UI points at it. After any change, run `node scripts/check-form-hooks.mjs`.

### Adding a third-party origin

Add the exact origin or URL to the narrowest matching `_headers` directive and run `npm run test:site`. The CSP tests name the blocked URI and directive.

## Further documentation

- [`docs/leak-gate.md`](docs/leak-gate.md): leak gate design, matching rules, keyed mode, residual risk.
- [`docs/rct-benchmark-config.md`](docs/rct-benchmark-config.md): how the broker scoring benchmark is supplied and pinned at runtime.
- [`CLAUDE.md`](CLAUDE.md): short rules for AI coding agents working in this repo.
- [`scripts/meta.md`](scripts/meta.md): firm facts for the chat knowledge base only. Pages, `llms.txt` and the prompt in `chat.ts` carry their own copies, so update those too.
- [`netlify.toml`](netlify.toml), [`_headers`](_headers), [`_redirects`](_redirects), [`scripts/build-dist.mjs`](scripts/build-dist.mjs): build, headers, redirects and publish boundary.
- [`tests/mutation/cases.mjs`](tests/mutation/cases.mjs): which breakage each site check must catch.
