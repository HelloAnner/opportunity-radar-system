# Local-First Opportunity Radar — System Design (`v1.0`)

- **Date:** 2026-12-18
- **Target Host:** Headless Mac mini (`1003`)
- **Storage Engine:** Local filesystem + in-memory indexes (`data/` only; zero external database, zero SQLite)
- **Implementation Stack:** TypeScript (Node 22 ESM backend + React/Vite Web Kanban workbench)
- **Primary Providers:** `boss_ego_lite` (Ego Lite human-like browser automation for Boss Zhipin, replacing `boss-agent-cli`), `Hiring-Radar` (zero-auth official ATS), `CSV` batch import, `URL` watchlist (extensible via `config/provider_packages.yml` open-source installer)
- **Human Interfaces:** Local Editorial Web Kanban Workbench (`http://127.0.0.1:4318`) + Telegram Bot (inline-button triage & threaded dossier delivery)

> **Core Thesis:** Decouple opportunity discovery from algorithmic app feeds and risky auto-apply bots by aligning compute spend with human intent. Rule-driven multi-provider ingestion feeds a local file queue (`01_queue/`), zero-token deterministic rules strip 65–75% of noise before any LLM call, lightweight scoring pushes ~8–10 high-fit cards per day to Telegram (`02_kanban/`), and expensive web-search enrichment (`tool / search`) runs **only** on the top 5–10% of leads explicitly moved by a human into the follow-up pool (`03_pool/`).

---

## 1. End-to-End Architecture

![End-to-End Opportunity Radar Workflow](./docs/assets/fig1-workflow-architecture.svg)

### Why Naive Pipelines Fail

1. **Auto-apply spam bots fail on platform enforcement.** Tools like `Jobs_Applier_AI_Agent` (~32.9k stars) optimize raw submission throughput via headless browser forms. Enterprise ATS systems and Boss Zhipin actively penalize automated greetings/submissions with slide CAPTCHAs, recruiter shadow-bans, and account lockouts.
2. **Single-provider scrapers miss half the market.** Domestic urgent openings and startup roles surface first on Boss Zhipin (high anti-bot friction, heavy agency noise), while hyperscalers, AI labs, and global remote teams post authoritative openings on official ATS platforms—Feishu Hire (`*.jobs.feishu.cn`), Moka (`app.mokahr.com`), Beisen (`*.zhiye.com`), Greenhouse, Ashby, Lever, and Workday—accessible via public JSON APIs with zero authentication. Meanwhile, referral spreadsheets (`CSV`) and direct links (`URL`) arrive out-of-band.
3. **Eager LLM + web-search batching wastes ~91% of budget.** Scraping 100 raw leads/day and running 3–5 web searches + full dossier generation on every role costs roughly **$4.50/day** and produces 40+ unread reports. Gating deep search behind human approval in `03_pool/` drops daily spend to **~$0.38/day** and caps human review under 3 minutes/day.
4. **Heavyweight self-hosted stacks add unnecessary ops drag.** Running Docker Compose, PostgreSQL, Redis, and a React frontend on a headless Mac mini (`1003`) for 10–30 active opportunities/week creates maintenance overhead with zero payoff over plain Markdown files moved atomically via `os.replace()`.

---

## 2. Repository & Runtime Directory Layout

State progression is encoded directly in directory membership. Both humans (via Obsidian / editor / Git) and coding agents share one inspectable source of truth on disk:

```text
opportunity-radar-system/
├── SYSTEM_DESIGN.md
├── docs/assets/                   # Workflow, funnel, and control-loop diagrams
├── config/
│   ├── providers.yml              # Per-provider declarative selection rules & rate caps
│   ├── company_aliases.yml        # Legal subsidiary <-> brand <-> English name mapping
│   └── blocklist.yml              # Outsourcing firms, agencies, and muted companies
├── profile/
│   ├── cv.md                      # Canonical candidate profile / skills inventory
│   └── rubric.yml                 # Scoring weights, hard floors, and opportunity tracks
├── inputs/
│   └── csv/                       # Drop folder for referral sheets & structured CSV exports
├── data/
│   ├── 01_queue/                  # Normalized raw leads awaiting zero-token filter + LLM score
│   ├── 02_kanban/                 # Scored pending cards (fit_score >= 70) pushed to Telegram
│   ├── 03_pool/                   # Human-approved follow-up leads triggering research worker
│   ├── 04_dossiers/               # Enriched, URL-cited intelligence briefs ready for outreach
│   ├── 99_archive/                # Dropped, expired, or closed opportunities
│   ├── 99_deadletter/             # Malformed upstream CLI payloads for debugging
│   └── index/
│       ├── fingerprints.jsonl     # Append-only hard IDs (90d suppression) & SimHash clusters
│       ├── sightings.json         # File-backed first_seen / last_seen age index (zero SQLite)
│       ├── provider_state.json    # Circuit breakers, daily caps, processed CSVs, rule runs
│       ├── url_snapshots.json     # ETag & link-set diff state for URL watchlists
│       └── activity.jsonl         # Append-only telemetry streamed live to Web UI via SSE
├── web/                           # React + TypeScript Editorial Warm-Stone Kanban UI
└── src/
    ├── core/                      # types.ts, paths.ts, config.ts, markdown.ts, simhash.ts, store.ts
    ├── providers/                 # installer.ts, hiringRadar.ts, bossEgoLite.ts, csvImport.ts, urlWatch.ts, runner.ts
    ├── pipeline/                  # hardFilter.ts, llmScorer.ts
    ├── research/                  # webSearch.ts, evidenceValidator.ts, searchWorker.ts
    ├── telegram/                  # bot.ts (card dispatch, inline callbacks, auth alerts)
    ├── scheduler/                 # scheduler.ts (5-field cron + 30s pool watcher)
    ├── server/                    # api.ts (Node HTTP REST API + SSE + static web/dist)
    └── cli.ts                     # Unified CLI entrypoint (`serve`, `run`, `providers`, `research`, `status`)
```

---

## 3. Multi-Provider Ingestion & Declarative Selection Rules

Every provider is a stateless adapter that accepts **multiple independent declarative rules** in `config/providers.yml`. A single pipeline can simultaneously monitor distinct opportunity tracks (`active_job_search`, `market_benchmark`, `strategic_company_watch`, `global_opportunities`) without mixing thresholds or cadences.

### 3.1 Provider 1: `boss_ego_lite` (Ego Lite Human-Like Browser Mode)

Replaces the retired `boss-agent-cli` (`httpx-only`) integration. Drives BOSS Zhipin directly through **`ego-browser nodejs`** inside Ego Lite using the user's real logged-in Chromium session—zero cURL cookie extraction, zero Playwright, zero private HTTP header spoofing.

- **Human-like interaction cadence:** Uses a single-flight mutex and one reusable TaskSpace (`opportunity-radar-boss`). Navigates to real BOSS web pages (`/web/geek/jobs`, `/job_detail/*.html`, `/web/geek/chat`), performs gentle wheel scrolling with randomized pauses, reading dwell between items (`jitter_sec: [10, 20]`), and per-character typing delays (`38–105 ms`) for explicit user-initiated greeting messages.
- **Two-phase deferred backfilling:** Scrolls and collects list cards first; runs deterministic deduplication and salary/activity filtering on list summaries; opens detail pages **only** on surviving leads, strictly capped by `max_details_per_day` (default `20/day`).
- **Hard safety stop & circuit breaker:** Before and after page loads, inspects URL/title/visible text for login walls, CAPTCHAs, or risk-control notices. Never attempts to solve or bypass any verification challenge: immediately calls `task.handOff()`, trips the `boss_ego_lite` circuit breaker, and alerts the operator via Telegram/Web UI to resolve it manually in the official page.
- **Resource discipline:** On normal completion, always calls `task.finish({ keep: [] })` and quits the Ego Lite app when `quit_app_after_task: true` on scheduled background scans.
- **Backward compatibility:** Existing cards on disk carrying `provider: boss_agent_cli` continue to render, sync chats, refresh JD, and draft replies seamlessly as Boss cards.

### 3.2 Provider 2: `Hiring-Radar` (Zero-Auth Official ATS Radar)

Wraps [`simonlin1212/Hiring-Radar`](https://github.com/simonlin1212/Hiring-Radar) (zero account, zero API key, ~90,000-company local index across 24 ATS engines refreshed weekly via `python3 hiring_radar.py --directory-update`). Supports three native query modes via `--json`:

1. **Company Watchlist Mode:** `python3 hiring_radar.py <company> --keyword <kw> --json` (Greenhouse, Ashby, Lever, SmartRecruiters, Workday).
2. **China Regional ATS Mode:** `python3 hiring_radar.py --local <key> --limit <N> --json` (direct Feishu Hire, Moka, and Beisen endpoints with zero anti-bot ban risk).
3. **Global / Remote Board Mode:** `python3 hiring_radar.py --board <boards> --country <CC> --keyword <kw> --recent-days 14 --no-agency --json`.

Passing `--save` maintains local SQLite `first_seen_at` / `last_seen_at` timestamps; listings seen continuously for `> 45 days` are automatically tagged as probable ghost/evergreen roles.

### 3.3 Providers 3 & 4: `CSV` Batch Import & `URL` Watchlist

- **`csv_import`:** Watches `inputs/csv/*.csv` and normalizes arbitrary column headers via declarative field maps so referral sheets or community exports enter `01_queue/` automatically.
- **`url_watch`:** Polls direct career pages or RSS/JSON feeds configured in `config/providers.yml`, using `ETag` + link-set hashing to emit only newly appeared postings.

### 3.4 Provider Contract Matrix

| Provider | Auth & Risk Profile | CLI / Adapter Interface | Rate Cap & Guard | Freshness Signal |
| :--- | :--- | :--- | :--- | :--- |
| **`boss_ego_lite`** | Real Ego Lite session; no cURL extraction | `ego-browser nodejs` human-like navigation & DOM read | `<= 20` details/day; `10–20 s` jitter; handOff + circuit halt | Recruiter activity tag on page |
| **`Hiring-Radar`** | Zero auth, zero API key; negligible risk | `hiring_radar.py` (`company`, `--local`, `--board`) `--json` | 6–12 h cron; `--no-agency` flag | SQLite `--save` first-seen age (`> 45 d` ghost flag) |
| **`CSV Import`** | Local file drop; zero risk | Watcher on `inputs/csv/` + column map | Single-pass batch ingest | Import timestamp / source tag |
| **`URL Watchlist`** | Public HTTP; low risk | Direct page/feed fetcher + link-set diff | 24 h poll + `ETag` / hash diff | First-seen diff timestamp |

### 3.5 Declarative Rule Configuration (`config/providers.yml`)

```yaml
providers:
  boss_ego_lite:
    enabled: true
    ego_binary: ego-browser
    global_limits:
      max_details_per_day: 20
      jitter_sec: [10, 20]
      scroll_steps: 4
      read_only: true
      quit_app_after_task: true
    rules:
      - id: boss_ai_agent_tier1
        track: active_job_search
        schedule: "0 10,16 * * 1-5"          # Weekday daytime browsing cadence
        args:
          query: "AI Agent"
          city: "Hangzhou"
          active: "3d"
          welfare: "dual-weekend"
        max_pages: 2
        hard_filter: { min_salary_k: 45, block_agencies: true }
        priority: high

      - id: boss_staff_platform_watch
        track: market_benchmark
        schedule: "0 11 * * 2,4"             # Twice-weekly comp & scope radar
        args:
          query: "Staff Infrastructure"
          city: "Shanghai"
          active: "7d"
        max_pages: 2
        hard_filter: { min_salary_k: 55, block_agencies: true }
        priority: normal

  hiring_radar:
    directory_refresh: weekly
    persist_sightings: true                  # Enables --save ghost-job age tracking
    rules:
      - id: ats_china_flagship_local
        track: active_job_search
        schedule: "0 */6 * * *"              # Zero auth; safe for 6h polling
        mode: local
        targets: ["bytedance", "tencent", "dji", "minimax", "moonshot"]
        keywords: ["Agent", "LLM Infra", "Harness", "Runtime"]
        hard_filter: { max_posting_age_days: 45, no_agency: true }
        priority: high

      - id: ats_global_remote_ai
        track: global_opportunities
        schedule: "0 */12 * * *"
        mode: board
        args:
          board: "ashby,greenhouse,lever"
          recent_days: 14
          no_agency: true
        keywords: ["Agent", "Applied AI", "Developer Tools"]
        priority: normal

  csv_import:
    watch_dir: "inputs/csv"
    rules:
      - id: referral_sheet_default
        track: active_job_search
        column_map:
          company: "Company"
          position: "Role"
          city: "Location"
          url: "Link"
          notes: "Referrer Note"
        priority: high

  url_watch:
    rules:
      - id: indie_ai_labs_careers
        track: strategic_company_watch
        schedule: "0 9 * * *"
        urls:
          - "https://example-ai-lab.com/careers"
        priority: high
```

---

## 4. File-Backed State Machine, Deduplication & Telegram HITL

![Daily Funnel Volume, Cost & Atomic File State Lifecycle](./docs/assets/fig2-funnel-and-state-machine.svg)

### 4.1 Two-Key Deduplication & Cross-Source Intent Signals

Naive deduplication fails in both directions: merging solely on `(company, title)` collapses distinct teams at large companies hiring for identical titles, while deduplicating solely by URL pushes duplicate cards when the same opening appears on Boss Zhipin and Feishu Hire.

The queue normalizer enforces a **two-tier identity contract** logged in `data/index/fingerprints.jsonl`:

1. **Hard idempotency key:** `(provider, source_job_id)`. Prevents re-ingesting an existing listing across cron cycles and enforces 90-day suppression for anything archived in `data/99_archive/`.
2. **Soft cross-source cluster key:** `(company_norm, title_norm, city, jd_simhash_bucket)`, where `company_norm` maps Chinese legal entities, subsidiaries, and English brand names via `config/company_aliases.yml`. When two providers match the same soft cluster with JD SimHash Hamming distance `<= 6`, the queue merges them into one card and attaches a `cross_sources: [boss_agent_cli, hiring_radar]` badge—turning cross-channel presence into a **positive active-headcount multiplier**.

### 4.2 Two-Stage Filtering & Funnel Economics

At a baseline of 100 newly scraped raw listings/day:

1. **Stage A — Zero-Token Hard Filter (`01_queue/`):** Drops blocklisted outsourcing agencies, `hr_active_days > 7` (Boss), `sighting_age_days > 45` (ATS), salary ceiling below rule minimum, and 90-day archived fingerprints. Typically cuts volume from **100 -> ~32 leads** at **$0 cost**.
2. **Stage B — Lightweight LLM Scorer (`eval_worker.py`):** Evaluates each surviving lead against `profile/cv.md` and `profile/rubric.yml` (~1.2k input tokens, ~250 output tokens) using strict JSON structured output (`fit_score: 0-100`, `pros[3]`, `red_flags[2]`, `open_questions[2]`). Leads scoring `>= 70` (or tagged `watchlist_override`) advance atomically via `os.replace()` to `data/02_kanban/` (~**9 cards/day**).

### 4.3 Telegram Inline-Button Triage Contract

Each file landing in `data/02_kanban/` dispatches one scannable Telegram card (Company, Position, Track, Score, Salary, Cross-Source Badge, 3-line Fit/Risk summary) with four compact callback buttons:

| Button Label | Callback Payload | Atomic File Transition & Side Effect |
| :--- | :--- | :--- |
| **[Follow-Up / Pool]** | `act:pool:<id>` | `os.replace(02_kanban/<id>.md, 03_pool/<id>.md)`; sets `status: pool_queued`, `research_status: pending`; wakes research worker |
| **[Watch]** | `act:watch:<id>` | Keeps file in `02_kanban/` with `status: watching` for weekly summary without spending search budget |
| **[Drop]** | `act:drop:<id>` | `os.replace(02_kanban/<id>.md, 99_archive/<id>.md)`; appends hard ID to `fingerprints.jsonl` (90-day suppression) |
| **[Mute Co.]** | `act:mute:<co_hash>` | Archives lead and appends `company_norm` to `config/blocklist.yml` so future crawls drop at zero tokens |

---

## 5. Post-Pool Research Loop (`Raw Lead -> Verified Dossier`)

When an approved file enters `data/03_pool/`, a background watcher (30 s poll) triggers `search_worker.py`—implementing the bottom feedback loop (`03_pool -> tool / search -> LLM`) keyed on `(company_norm, position_name, city)`.

### 5.1 Bounded Four-Angle Search Protocol

Every research run is hard-capped at **`max_search_calls = 6`** and **`wall_timeout = 90 s`**:

1. **Business & Financial Health (1–2 queries):** Funding rounds, recent product launches, restructurings, or layoff signals within the past 18 months.
2. **Engineering & Culture Ground Truth (1–2 queries):** Developer and career community signals on engineering velocity, management turnover, on-call/overtime norms, and real tech stack vs. JD claims.
3. **Role Legitimacy & Comp Bands (1 query):** Cross-check `Hiring-Radar` SQLite sighting age against public compensation benchmarks for the equivalent level and city.
4. **Outreach Positioning & Screening Questions (0–1 query + `profile/cv.md`):** Align concrete achievements in `cv.md` to the team's public engineering challenges to generate 3 sharp screening questions and a non-generic first-contact angle.

### 5.2 Evidence-Grounding Contract (Anti-Hallucination Gate)

Before a dossier is promoted from `03_pool/` to `04_dossiers/`, `evidence_validator.py` verifies:
- Every factual claim in the Company & Team Ground Truth section terminates with a citation tag (`[src:N]`) mapped to a real URL returned in the current tool session.
- Any section with zero retrieved evidence emits `UNVERIFIED -- manual check required` instead of speculative filler.
- Upon passing validation, the worker atomically writes `data/04_dossiers/<id>.md` and sends an executive summary as a **Telegram thread reply** (`reply_to_message_id`) on the original triage card.

### 5.3 Canonical Enriched Dossier Schema (`data/04_dossiers/opp_8f2a.md`)

```markdown
---
id: opp_8f2a
status: dossier_ok
company_norm: "acme_ai_labs"
position_name: "Staff AI Agent Runtime Engineer"
providers: [boss_agent_cli, hiring_radar]
rule_id: boss_ai_agent_tier1
fit_score: 86
sighting_age_days: 6
tg_msg_id: 94108
research_budget_used: { searches: 5, latency_sec: 41.2, citations: 5 }
---

## 1. Triage Verdict & Cross-Source Signals
- Matched on Boss Zhipin (HR active 1d ago) and Feishu Hire (first seen 6d ago) [src:1].
- Core fit: local-first agent orchestration + Mac/Linux sandbox harness aligns with cv.md.

## 2. Company & Team Ground Truth (Evidence-Backed)
- Business trajectory: Series B closed Q2 2026 ($48M); enterprise agent SDK shipped Oct 2026 [src:2].
- Engineering culture: Fast shipping cadence; mixed reviews on on-call rotation in infra team [src:3].
- Comp benchmark (Hangzhou, Staff): 60k-80k RMB/mo x 15 reported across 2026 offers [src:4].
- Direct hiring manager org chart: UNVERIFIED -- manual check required.

## 3. Recommended Outreach Angle & 3 Screening Questions
- Lead with production harness architecture & deterministic tool-isolation benchmark.
- Q1: How is agent state persisted across multi-hour tool sessions today? [src:5]

## Sources
- [src:1] https://...
- [src:2] https://...
```

---

## 6. Nested Multi-Timescale Control Loops

![Nested Multi-Timescale Control Loops](./docs/assets/fig3-nested-control-loops.svg)

1. **Inner Loop (Every 6 h / 1–2× Weekday — Automated Ingestion & Hard Filter):** Runs provider rules, enforces dedup + freshness gates, and scores surviving leads into `02_kanban/`.
2. **Middle Loop (Daily, <3 Min — Human Telegram Triage & Post-Pool Research):** Operator taps `[Pool] / [Watch] / [Drop]` on ~9 cards; only the 2–3 leads entering `03_pool/` trigger bounded 6-query web research and receive cited replies.
3. **Outer Loop (Weekly — Rule & Rubric Calibration):** Operator reviews `99_archive/` drops and muted companies to tighten `config/providers.yml`, expand `config/company_aliases.yml`, and refine `profile/rubric.yml` so signal-to-noise compounds weekly.

---

## 7. Operational Topology, Failure Boundaries & Rollout Plan

### 7.1 Mac mini (`1003`) Deployment Topology

- **Runtime:** Single Python `uv` environment; `< 120 MB` idle RAM (zero Postgres/Redis/Docker daemons, zero resident browser processes).
- **Scheduling (`launchd`):**
  - `Hiring-Radar`: every 6 hours (`--directory-update` weekly).
  - `boss_ego_lite`: weekday daytime browsing via Ego Lite (closes task space and quits app when `quit_app_after_task: true`).
  - `csv_import` / `url_watch`: daily or on file arrival.
  - Always-on lightweight `asyncio` service: Telegram long-polling bot + 30 s `data/03_pool/` directory watcher.
- **Browser discipline:** `ego lite` stays closed by default; launched on demand for scheduled scans or explicit user actions, then closed immediately via `task.finish({ keep: [] })` (and app quit when `quit_app_after_task: true`).

### 7.2 Explicit Failure Boundaries & Mitigations

| Failure Mode | Detection Trigger | Deterministic Mitigation |
| :--- | :--- | :--- |
| **Boss CAPTCHA / session expiry** | Login redirect, slider/CAPTCHA prompt, or risk notice detected on page | Call `task.handOff()`, trip circuit breaker for `boss_ego_lite` only, push `[AUTH_REQUIRED]` alert; human completes step in Ego Lite and resets circuit. |
| **Upstream CLI schema drift** | `schema_version` mismatch or Pydantic validation error | Dump raw payload to `data/99_deadletter/<ts>.json` and alert Telegram once; never corrupt `data/01_queue/`. |
| **Chinese/English entity aliasing** | Legal subsidiary name on Boss diverges from brand on ATS | Resolve through `config/company_aliases.yml`; fall back to LLM entity matching when JD SimHash overlaps. |
| **Sparse private-company web footprint** | `< 2` relevant hits within 6-query cap | Stop cleanly at budget cap, emit `UNVERIFIED -- manual check required`, never loop indefinitely. |

### 7.3 Three-Phase Implementation Roadmap

1. **Phase 1 — Zero-Risk Core Spine (Days 1–3):** Build directory state machine (`01_queue/` through `99_archive/`), canonical Markdown/YAML serializer, `Hiring-Radar` + `CSV` adapters, two-key deduplication, zero-token pre-filter, LLM scorer, and Telegram inline-button bot. Validate end-to-end with zero account-ban exposure.
2. **Phase 2 — Post-Pool Research Worker (Days 4–5):** Wire the `03_pool/` watcher, 4-angle bounded web-search worker (`<= 6` queries, `90 s` timeout), `evidence_validator.py`, `04_dossiers/` writer, and Telegram thread-reply delivery.
3. **Phase 3 — Active-Market `boss_ego_lite` Provider & Calibration (Days 6–7):** Enable `boss_ego_lite` rules driven by Ego Lite human-like browsing with deferred detail enrichment, `10–20 s` jitter, daily detail cap (`<= 20`), and handOff circuit breaking; establish weekly outer-loop calibration from `99_archive/` telemetry.
