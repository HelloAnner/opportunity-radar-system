# Opportunity Radar System

Local-first, **zero-database** (pure file + in-memory) TypeScript Opportunity Radar with installable open-source providers (`Hiring-Radar`) plus native **Ego Lite** human-like browser automation for BOSS Zhipin (`boss_ego_lite`, replacing `boss-agent-cli`), declarative per-provider selection rules, Telegram HITL triage, bounded post-pool web research, and an Editorial Warm-Stone Web Kanban workbench.

All runtime state lives strictly under `data/` (`01_queue/`, `02_kanban/`, `03_pool/`, `04_dossiers/`, `99_archive/`, `99_deadletter/`, `index/`, `inputs/csv/`, `providers/`).

## Quick Start

```bash
cd ~/opportunity-radar-system

# 1. Verify or install open-source provider systems into vendor/
npm run providers:doctor
npm run providers:install

# 2. Run a provider ingestion + filter + scoring pass via CLI
npm run pipeline:run

# 3. Build backend & Web Kanban UI and launch the workbench
npm run build
npm run start
# Open http://127.0.0.1:4318
```

## Optional Environment Variables

- **LLM Scoring & Dossier Synthesis** (falls back to deterministic rubric scoring & evidence templates when unset):
  - `OPENAI_API_KEY` (or `LLM_API_KEY` + `LLM_BASE_URL` + `LLM_MODEL`)
  - or `ANTHROPIC_API_KEY`
- **Web Search Backends for Post-Pool Research** (falls back to built-in zero-key DuckDuckGo HTML search when unset):
  - `TAVILY_API_KEY` or `BRAVE_API_KEY` or `SERPER_API_KEY`
- **Telegram HITL Bot** (standby when unset):
  - `TELEGRAM_BOT_TOKEN` & `TELEGRAM_CHAT_ID`
- **Server Port / Host**:
  - `PORT=4318` (default), `HOST=127.0.0.1` (default; set `HOST=0.0.0.0` to access over Tailscale from `1001`)

## Boss Zhipin Setup (Ego Lite Human-Like Browser Mode)

`boss-agent-cli` and cURL cookie import have been retired. The system now drives BOSS Zhipin directly through **Ego Lite** (`ego-browser nodejs`) using your real logged-in browser session with human-like pacing (gentle wheel scrolling, reading dwell pauses, per-character typing cadence, daily detail caps, and single-flight locking):

1. Open **Ego Lite** (`/Applications/ego lite.app`) and make sure you are logged into `https://www.zhipin.com`.
2. Scheduled runs (`boss_ego_lite` in `config/providers.yml`) automatically close their task space after finishing and quit Ego Lite when `quit_app_after_task: true` to save resources.
3. If BOSS Zhipin shows a login wall, CAPTCHA, or risk-control prompt, automation **immediately stops**, hands control back to you in Ego Lite, and trips the `boss_ego_lite` circuit breaker (never attempting to bypass verification). Complete it manually in the official page, then reset the circuit breaker in the Web UI Providers panel.
4. Check runtime readiness anytime via the Providers panel or `GET /api/providers/boss/status`.

## Architecture & Tests

- Full architecture specification: [SYSTEM_DESIGN.md](./SYSTEM_DESIGN.md)
- Run test suite: `npm test`
