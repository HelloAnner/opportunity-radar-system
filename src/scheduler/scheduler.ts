import type { RadarStore } from "../core/store.js";
import { processQueue } from "../pipeline/llmScorer.js";
import type { ProviderRunner } from "../providers/runner.js";
import type { PostPoolResearchWorker } from "../research/searchWorker.js";
import type { TelegramHitlBot } from "../telegram/bot.js";

function matchCronField(field: string, value: number): boolean {
  if (field === "*") return true;
  for (const part of field.split(",")) {
    if (part.startsWith("*/")) {
      const step = Number(part.slice(2));
      if (step > 0 && value % step === 0) return true;
    } else if (part.includes("-")) {
      const [lo, hi] = part.split("-").map(Number);
      if (lo !== undefined && hi !== undefined && value >= lo && value <= hi) return true;
    } else if (Number(part) === value) {
      return true;
    }
  }
  return false;
}

export function cronMatchesDate(expr: string, date: Date): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];
  return (
    matchCronField(min, date.getMinutes()) &&
    matchCronField(hour, date.getHours()) &&
    matchCronField(dom, date.getDate()) &&
    matchCronField(mon, date.getMonth() + 1) &&
    matchCronField(dow, date.getDay())
  );
}

export class RadarScheduler {
  private cronTimer?: NodeJS.Timeout;
  private poolTimer?: NodeJS.Timeout;
  private lastMinuteKey = "";

  constructor(
    private readonly store: RadarStore,
    private readonly runner: ProviderRunner,
    private readonly researchWorker: PostPoolResearchWorker,
    private readonly telegram: TelegramHitlBot,
  ) {}

  start(): void {
    // 1. Poll 03_pool/ every 30s for any pending research files (including manually dropped files)
    this.poolTimer = setInterval(() => {
      void this.researchWorker.processPendingPool().catch(() => {});
    }, 30_000);

    // 2. React instantly when a card moves into 03_pool via Web UI or Telegram
    this.store.on("pool_queued", (rec: { frontmatter: { id: string } }) => {
      void this.researchWorker.researchById(rec.frontmatter.id).catch(() => {});
    });

    // 3. Check 5-field cron schedules once per minute
    this.cronTimer = setInterval(() => {
      void this.tickCron().catch(() => {});
    }, 30_000);
  }

  stop(): void {
    if (this.poolTimer) clearInterval(this.poolTimer);
    if (this.cronTimer) clearInterval(this.cronTimer);
  }

  private async tickCron(): Promise<void> {
    const now = new Date();
    const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    if (minuteKey === this.lastMinuteKey) return;
    this.lastMinuteKey = minuteKey;

    const cfg = this.store.config.loadProvidersConfig().providers;
    let ingestedAny = false;

    const runIfDue = async (
      provider:
        | "hiring_radar"
        | "boss_ego_lite"
        | "freelance_feeds"
        | "upwork_ego_lite"
        | "csv_import"
        | "url_watch",
      enabled: boolean,
      rules: Array<{ id: string; enabled: boolean; schedule: string }>,
    ) => {
      if (!enabled) return;
      for (const rule of rules) {
        if (!rule.enabled) continue;
        if (cronMatchesDate(rule.schedule, now)) {
          const res = await this.runner.runRule(provider, rule.id);
          if (res.ingested > 0 || res.cross_merged > 0) ingestedAny = true;
        }
      }
    };

    await runIfDue("hiring_radar", cfg.hiring_radar.enabled, cfg.hiring_radar.rules);
    await runIfDue("freelance_feeds", cfg.freelance_feeds.enabled, cfg.freelance_feeds.rules);
    await runIfDue("csv_import", cfg.csv_import.enabled, cfg.csv_import.rules);
    await runIfDue("url_watch", cfg.url_watch.enabled, cfg.url_watch.rules);
    await runIfDue("upwork_ego_lite", cfg.upwork_ego_lite.enabled, cfg.upwork_ego_lite.rules);
    await runIfDue("boss_ego_lite", cfg.boss_ego_lite.enabled, cfg.boss_ego_lite.rules);

    if (ingestedAny) {
      await processQueue(this.store, {
        resolveCompanyTier: (rec) => this.researchWorker.companyCache.getTierForOpportunity(rec)?.tier,
        onPromotedToKanban: async (rec) => {
          this.researchWorker.enqueueAutoResearch(rec.frontmatter.id);
          await this.telegram.sendKanbanCard(rec);
        },
      });
    }
  }
}
