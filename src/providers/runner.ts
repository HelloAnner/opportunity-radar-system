import type { RadarStore } from "../core/store.js";
import type { ProviderType, RuleRunResult } from "../core/types.js";
import { runBossEgoRule } from "./bossEgoLite.js";
import { runCsvRule } from "./csvImport.js";
import { runFreelanceFeedRule } from "./freelanceFeeds.js";
import { runHiringRadarRule } from "./hiringRadar.js";
import { runUpworkEgoRule } from "./upworkEgoLite.js";
import { runUrlWatchRule } from "./urlWatch.js";

export interface RunnerHooks {
  onBossCircuitTripped?: (reason: string, recoveryAction?: string) => Promise<void>;
  onUpworkCircuitTripped?: (reason: string, recoveryAction?: string) => Promise<void>;
}

export class ProviderRunner {
  constructor(
    private readonly store: RadarStore,
    private readonly hooks?: RunnerHooks,
  ) {}

  async runRule(provider: ProviderType, ruleId: string): Promise<RuleRunResult> {
    const cfg = this.store.config.loadProvidersConfig().providers;

    if (provider === "hiring_radar") {
      const rule = cfg.hiring_radar.rules.find((r) => r.id === ruleId);
      if (!rule) throw new Error(`Hiring-Radar rule not found: ${ruleId}`);
      return runHiringRadarRule(rule, this.store);
    }
    if (provider === "boss_ego_lite" || provider === "boss_agent_cli") {
      const rule = cfg.boss_ego_lite.rules.find((r) => r.id === ruleId);
      if (!rule) throw new Error(`Boss Ego Lite rule not found: ${ruleId}`);
      return runBossEgoRule(rule, this.store, {
        onCircuitTripped: this.hooks?.onBossCircuitTripped,
      });
    }
    if (provider === "csv_import") {
      const rule = cfg.csv_import.rules.find((r) => r.id === ruleId);
      if (!rule) throw new Error(`CSV rule not found: ${ruleId}`);
      return runCsvRule(rule, this.store, { forceReprocess: true });
    }
    if (provider === "url_watch") {
      const rule = cfg.url_watch.rules.find((r) => r.id === ruleId);
      if (!rule) throw new Error(`URL Watch rule not found: ${ruleId}`);
      return runUrlWatchRule(rule, this.store);
    }
    if (provider === "freelance_feeds") {
      const rule = cfg.freelance_feeds.rules.find((r) => r.id === ruleId);
      if (!rule) throw new Error(`Freelance Feeds rule not found: ${ruleId}`);
      return runFreelanceFeedRule(rule, this.store);
    }
    if (provider === "upwork_ego_lite") {
      const rule = cfg.upwork_ego_lite.rules.find((r) => r.id === ruleId);
      if (!rule) throw new Error(`Upwork Ego Lite rule not found: ${ruleId}`);
      return runUpworkEgoRule(rule, this.store, {
        onCircuitTripped: this.hooks?.onUpworkCircuitTripped,
      });
    }

    throw new Error(`Unsupported provider for rule execution: ${provider}`);
  }

  async runProvider(provider: ProviderType): Promise<RuleRunResult[]> {
    const cfg = this.store.config.loadProvidersConfig().providers;
    const results: RuleRunResult[] = [];

    if (provider === "hiring_radar" && cfg.hiring_radar.enabled) {
      for (const rule of cfg.hiring_radar.rules) {
        if (rule.enabled) results.push(await runHiringRadarRule(rule, this.store));
      }
    } else if ((provider === "boss_ego_lite" || provider === "boss_agent_cli") && cfg.boss_ego_lite.enabled) {
      for (const rule of cfg.boss_ego_lite.rules) {
        if (rule.enabled) {
          const res = await runBossEgoRule(rule, this.store, {
            onCircuitTripped: this.hooks?.onBossCircuitTripped,
          });
          results.push(res);
          if (res.circuit_tripped) break;
        }
      }
    } else if (provider === "csv_import" && cfg.csv_import.enabled) {
      for (const rule of cfg.csv_import.rules) {
        if (rule.enabled) results.push(await runCsvRule(rule, this.store));
      }
    } else if (provider === "url_watch" && cfg.url_watch.enabled) {
      for (const rule of cfg.url_watch.rules) {
        if (rule.enabled) results.push(await runUrlWatchRule(rule, this.store));
      }
    } else if (provider === "freelance_feeds" && cfg.freelance_feeds.enabled) {
      for (const rule of cfg.freelance_feeds.rules) {
        if (rule.enabled) results.push(await runFreelanceFeedRule(rule, this.store));
      }
    } else if (provider === "upwork_ego_lite" && cfg.upwork_ego_lite.enabled) {
      for (const rule of cfg.upwork_ego_lite.rules) {
        if (rule.enabled) {
          const res = await runUpworkEgoRule(rule, this.store, {
            onCircuitTripped: this.hooks?.onUpworkCircuitTripped,
          });
          results.push(res);
          if (res.circuit_tripped) break;
        }
      }
    }

    return results;
  }

  async runAllEnabled(): Promise<RuleRunResult[]> {
    const results: RuleRunResult[] = [];
    for (const provider of [
      "hiring_radar",
      "freelance_feeds",
      "csv_import",
      "url_watch",
      "upwork_ego_lite",
      "boss_ego_lite",
    ] as const) {
      const partial = await this.runProvider(provider);
      results.push(...partial);
    }
    return results;
  }
}
