#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { ConfigManager } from "./core/config.js";
import { resolveRadarPaths } from "./core/paths.js";
import { syncPoolCategoryFiles } from "./core/poolFiles.js";
import { RadarStore } from "./core/store.js";
import type { ProviderType } from "./core/types.js";
import { localizeActiveCardsToEnglish, processQueue, resolveLlmConfig } from "./pipeline/llmScorer.js";
import { ProviderInstaller } from "./providers/installer.js";
import { ProviderRunner } from "./providers/runner.js";
import { PostPoolResearchWorker } from "./research/searchWorker.js";
import { RadarScheduler } from "./scheduler/scheduler.js";
import { createRadarServer } from "./server/api.js";
import { TelegramHitlBot } from "./telegram/bot.js";

function loadDotEnv(rootDir: string): void {
  const envFile = path.join(rootDir, ".env");
  if (!fs.existsSync(envFile)) return;
  for (const rawLine of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    // Project .env overrides ambient shell LLM/config defaults so direct `node dist/cli.js` matches `start-prod.sh`
    if (!(key in process.env) || key.startsWith("LLM_") || key.startsWith("DASHSCOPE_")) {
      process.env[key] = val;
    }
  }
}

function bootstrap() {
  const paths = resolveRadarPaths();
  loadDotEnv(paths.rootDir);
  const config = new ConfigManager(paths);
  const store = new RadarStore(paths, config);
  const installer = new ProviderInstaller(store);

  let telegramRef: TelegramHitlBot | undefined;
  const researchWorker = new PostPoolResearchWorker(store, {
    onDossierReady: async (rec) => {
      if (telegramRef) await telegramRef.sendDossierReply(rec);
    },
  });
  const telegram = new TelegramHitlBot(store, researchWorker);
  telegramRef = telegram;

  const runner = new ProviderRunner(store, {
    onBossCircuitTripped: async (reason, recovery) => {
      await telegram.sendAlert(
        "[AUTH_REQUIRED] boss_ego_lite circuit paused",
        `${reason}\n${recovery ?? "Please finish login or verification in Ego Lite and reset the circuit breaker."}`,
      );
    },
    onUpworkCircuitTripped: async (reason, recovery) => {
      await telegram.sendAlert(
        "[AUTH_REQUIRED] upwork_ego_lite circuit paused",
        `${reason}\n${recovery ?? "Please finish login or Cloudflare check in Ego Lite and reset the Upwork circuit breaker."}`,
      );
    },
  });

  return { paths, config, store, installer, runner, researchWorker, telegram };
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "serve";
  const ctx = bootstrap();

  if (cmd === "serve") {
    const port = Number(process.env.PORT ?? args[1] ?? 4318);
    const host = process.env.HOST ?? "127.0.0.1";
    const scheduler = new RadarScheduler(
      ctx.store,
      ctx.runner,
      ctx.researchWorker,
      ctx.telegram,
    );
    const server = createRadarServer({
      store: ctx.store,
      installer: ctx.installer,
      runner: ctx.runner,
      researchWorker: ctx.researchWorker,
      telegram: ctx.telegram,
    });

    scheduler.start();
    ctx.telegram.startPolling();
    syncPoolCategoryFiles(ctx.store, ctx.paths.poolDir);

    server.listen(port, host, () => {
      const llmCfg = resolveLlmConfig();
      console.log(`[opportunity-radar] Web Kanban + API listening at http://${host}:${port}`);
      console.log(`[opportunity-radar] Data directory (file + memory, zero DB): ${ctx.paths.dataDir}`);
      console.log(
        `[opportunity-radar] LLM: ${llmCfg.provider === "none" ? "heuristic_fallback (no key)" : `${llmCfg.provider}:${llmCfg.model} @ ${llmCfg.baseUrl} (emb=${llmCfg.embeddingModel ?? "none"})`}`,
      );
      console.log(`[opportunity-radar] Counts:`, ctx.store.getStageCounts());
      console.log(`[opportunity-radar] Telegram HITL: ${ctx.telegram.isConfigured() ? "ACTIVE" : "standby (set TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID)"}`);
    });

    const shutdown = () => {
      scheduler.stop();
      ctx.telegram.stop();
      server.close(() => process.exit(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (cmd === "providers") {
    const sub = args[1] ?? "doctor";
    if (sub === "install") {
      const targetId = args[2];
      const pkgs = targetId
        ? ctx.installer.listPackages().filter((p) => p.id === targetId)
        : ctx.installer.listPackages();
      for (const pkg of pkgs) {
        console.log(`Installing ${pkg.name} (${pkg.repo_url})...`);
        const res = await ctx.installer.installPackage(pkg.id);
        console.log(JSON.stringify(res, null, 2));
      }
      return;
    }
    if (sub === "doctor" || sub === "list") {
      const statuses = await ctx.installer.checkAllHealth();
      console.log(JSON.stringify(statuses, null, 2));
      return;
    }
  }

  if (cmd === "run") {
    const provider = args[1] as ProviderType | undefined;
    const ruleId = args[2];
    const results =
      provider && ruleId
        ? [await ctx.runner.runRule(provider, ruleId)]
        : provider
          ? await ctx.runner.runProvider(provider)
          : await ctx.runner.runAllEnabled();

    const queueReport = await processQueue(ctx.store, {
      resolveCompanyTier: (rec) => ctx.researchWorker.companyCache.getTierForOpportunity(rec)?.tier,
      onPromotedToKanban: async (rec) => {
        ctx.researchWorker.enqueueAutoResearch(rec.frontmatter.id);
        await ctx.telegram.sendKanbanCard(rec);
      },
    });
    console.log(JSON.stringify({ ruleResults: results, queueReport, counts: ctx.store.getStageCounts() }, null, 2));
    return;
  }

  if (cmd === "research") {
    const id = args[1];
    if (id) {
      const rec = await ctx.researchWorker.researchById(id);
      console.log(JSON.stringify(rec.frontmatter, null, 2));
    } else {
      const count = await ctx.researchWorker.processPendingPool();
      console.log(JSON.stringify({ researched: count, counts: ctx.store.getStageCounts() }, null, 2));
    }
    return;
  }

  if (cmd === "enrich-en") {
    const force = args.includes("--force");
    const res = await localizeActiveCardsToEnglish(ctx.store, { force });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "status") {
    console.log(
      JSON.stringify(
        {
          dataDir: ctx.paths.dataDir,
          counts: ctx.store.getStageCounts(),
          providerState: ctx.store.getProviderState(),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.error(`Unknown command: ${cmd}. Supported: serve | run [provider] [rule_id] | providers [install|doctor] | research [id] | enrich-en [--force] | status`);
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
