import { parseProjectBudget, shortHash } from "../core/simhash.js";
import type { RadarStore } from "../core/store.js";
import type { ProvidersConfig, RawLeadInput, RuleRunResult, UpworkRule } from "../core/types.js";
import {
  checkEgoBrowserHealth,
  egoCommonPreludeJs,
  runEgoBrowserScript,
  type EgoBrowserRuntimeInfo,
} from "./egoBase.js";

const UPWORK_TASK_SPACE_NAME = "opportunity-radar-upwork";

type UpworkEgoConfig = ProvidersConfig["providers"]["upwork_ego_lite"];

export interface UpworkRiskDetection {
  blocked: boolean;
  code?: "AUTH_REQUIRED" | "CAPTCHA_REQUIRED" | "CLOUDFLARE_CHALLENGE" | "ENVIRONMENT_RISK";
  message?: string;
  recovery_action?: string;
}

export function buildUpworkSearchUrl(
  rule: Pick<UpworkRule, "query" | "url" | "contract_type" | "min_hourly_usd" | "min_fixed_usd">,
): string {
  if (rule.url?.trim()) return rule.url.trim();
  const params = new URLSearchParams();
  if (rule.query?.trim()) params.set("q", rule.query.trim());
  params.set("sort", "recency");
  if (rule.contract_type === "hourly") {
    params.set("t", "0");
    if (rule.min_hourly_usd) params.set("hourly_rate", `${rule.min_hourly_usd}-`);
  } else if (rule.contract_type === "fixed") {
    params.set("t", "1");
    if (rule.min_fixed_usd) params.set("amount", `${rule.min_fixed_usd}-`);
  }
  return `https://www.upwork.com/nx/search/jobs/?${params.toString()}`;
}

/**
 * Inspects an Upwork page URL/title/visible text for login walls, Cloudflare Turnstile / human checks,
 * or access blocks. Never attempts to solve or bypass any verification gate.
 */
export function detectUpworkRiskOrAuthState(input: {
  url?: string;
  title?: string;
  text?: string;
}): UpworkRiskDetection {
  const url = String(input.url ?? "").toLowerCase();
  const title = String(input.title ?? "").toLowerCase();
  const text = String(input.text ?? "");
  const combined = `${url}\n${title}\n${text.slice(0, 3500)}`;

  if (
    url.includes("/account-security/login") ||
    url.includes("/ab/account-security") ||
    /log\s*in\s*to\s*upwork|sign\s*in\s*to\s*upwork/i.test(combined)
  ) {
    return {
      blocked: true,
      code: "AUTH_REQUIRED",
      message: "Upwork 当前未登录或需要重新登录，已停止自动化扫描。",
      recovery_action: "请在 Ego Lite 中登录 Upwork（https://www.upwork.com）后，点击「重置 Upwork 熔断」恢复任务。",
    };
  }

  if (
    url.includes("cdn-cgi/challenge") ||
    title.includes("just a moment") ||
    title.includes("attention required") ||
    /verify\s+you\s+are\s+human|checking\s+if\s+the\s+site\s+connection\s+is\s+secure|cloudflare|perimeterx|press\s+&\s+hold|human\s+verification/i.test(
      combined,
    )
  ) {
    return {
      blocked: true,
      code: "CLOUDFLARE_CHALLENGE",
      message: "检测到 Upwork 人机验证 / Cloudflare Challenge，已立即停止并移交人工处理。",
      recovery_action: "请在 Ego Lite 的 Upwork 页面手动完成验证并确认列表可正常浏览后，点击「重置 Upwork 熔断」。",
    };
  }

  if (/access\s+denied|unusual\s+traffic|account\s+suspended|temporarily\s+blocked/i.test(combined)) {
    return {
      blocked: true,
      code: "ENVIRONMENT_RISK",
      message: "检测到 Upwork 访问受限提示，已停止自动化访问并开启熔断。",
      recovery_action: "请在 Ego Lite 中人工确认 Upwork 页面恢复正常后，再重置熔断。",
    };
  }

  return { blocked: false };
}

export async function checkUpworkEgoLiteHealth(cfg?: UpworkEgoConfig): Promise<EgoBrowserRuntimeInfo> {
  return checkEgoBrowserHealth(cfg?.ego_binary?.trim() || "ego-browser");
}

function upworkPreludeJs(payload: Record<string, unknown>, minDelayMs: number, maxDelayMs: number): string {
  return `
${egoCommonPreludeJs(UPWORK_TASK_SPACE_NAME, payload, minDelayMs, maxDelayMs)}
const inspectUpworkGuard = async (page) => {
  const url = String((await page.url()) || "");
  const title = String((await page.title()) || "");
  const bodySnippet = await page.evaluate(() => (document.body?.innerText || "").slice(0, 3500)).catch(() => "");
  const lowerUrl = url.toLowerCase();
  const lowerTitle = title.toLowerCase();
  const combined = lowerUrl + "\\n" + lowerTitle + "\\n" + bodySnippet;
  if (lowerUrl.includes("/account-security/login") || lowerUrl.includes("/ab/account-security") || /log\\s*in\\s*to\\s*upwork|sign\\s*in\\s*to\\s*upwork/i.test(combined)) {
    return { blocked: true, code: "AUTH_REQUIRED", url, title, message: "Upwork 当前未登录或需要重新登录，已停止自动化扫描。" };
  }
  if (lowerUrl.includes("cdn-cgi/challenge") || lowerTitle.includes("just a moment") || lowerTitle.includes("attention required") || /verify\\s+you\\s+are\\s+human|checking\\s+if\\s+the\\s+site\\s+connection\\s+is\\s+secure|cloudflare|perimeterx|press\\s+&\\s+hold|human\\s+verification/i.test(combined)) {
    return { blocked: true, code: "CLOUDFLARE_CHALLENGE", url, title, message: "检测到 Upwork 人机验证 / Cloudflare Challenge，已立即停止并移交人工处理。" };
  }
  if (/access\\s+denied|unusual\\s+traffic|account\\s+suspended|temporarily\\s+blocked/i.test(combined)) {
    return { blocked: true, code: "ENVIRONMENT_RISK", url, title, message: "检测到 Upwork 访问受限提示，已停止自动化访问并开启熔断。" };
  }
  return { blocked: false, url, title };
};
`;
}

interface RawUpworkCard {
  job_id: string;
  title: string;
  url: string;
  job_type: string;
  budget: string;
  posted: string;
  client_info: string;
  skills: string[];
  description: string;
}

interface UpworkScriptResult {
  ok: boolean;
  risk?: { blocked: boolean; code: string; message: string; url?: string; title?: string };
  items: RawUpworkCard[];
  error?: string;
}

function tripUpworkCircuit(
  store: RadarStore,
  risk: { code?: string; message?: string; recovery_action?: string },
  hooks?: { onCircuitTripped?: (reason: string, recoveryAction?: string) => Promise<void> },
): Promise<string> {
  const errMsg = `[${risk.code || "CLOUDFLARE_CHALLENGE"}] ${risk.message || "Upwork 页面触发登录或人机验证"}`;
  const recovery =
    risk.recovery_action ||
    "请在 Ego Lite 中打开 Upwork 官方页面完成登录或验证，确认正常后再点击「重置 Upwork 熔断」。";
  store.openCircuit("upwork_ego_lite", errMsg, recovery);
  return (hooks?.onCircuitTripped?.(errMsg, recovery).catch(() => {}) ?? Promise.resolve()).then(
    () => errMsg,
  );
}

export async function runUpworkEgoRule(
  rule: UpworkRule,
  store: RadarStore,
  hooks?: { onCircuitTripped?: (reason: string, recoveryAction?: string) => Promise<void> },
): Promise<RuleRunResult> {
  const startedAt = new Date().toISOString();
  const result: RuleRunResult = {
    provider: "upwork_ego_lite",
    rule_id: rule.id,
    started_at: startedAt,
    finished_at: startedAt,
    fetched: 0,
    ingested: 0,
    deduped: 0,
    cross_merged: 0,
    deadlettered: 0,
  };

  if (store.isCircuitOpen("upwork_ego_lite")) {
    const circuit = store.getProviderState().circuits["upwork_ego_lite"];
    result.circuit_tripped = true;
    result.error = `Circuit breaker OPEN: ${circuit?.reason ?? "auth/challenge halt"}. 请在 Ego Lite 中完成 Upwork 登录/验证后重置熔断。`;
    result.finished_at = new Date().toISOString();
    store.recordRuleRun(result);
    return result;
  }

  const cfg = store.config.loadProvidersConfig().providers.upwork_ego_lite;
  const binary = cfg.ego_binary?.trim() || "ego-browser";
  const health = await checkUpworkEgoLiteHealth(cfg);
  if (!health.available) {
    result.error = `ego-browser 未就绪（${binary}）: ${health.error ?? "not found"}`;
    result.finished_at = new Date().toISOString();
    store.recordRuleRun(result);
    return result;
  }

  const [jitterMin, jitterMax] = cfg.global_limits.jitter_sec;
  const scrollSteps = Math.max(2, Math.min(6, cfg.global_limits.scroll_steps ?? 3));
  const searchUrl = buildUpworkSearchUrl(rule);
  const maxItems = Math.max(1, Math.min(25, rule.max_items || 15));

  try {
    const script = `
${upworkPreludeJs({ searchUrl, maxItems, scrollSteps }, Math.max(1200, jitterMin * 250), Math.max(2400, jitterMax * 250))}
let task;
let handedOff = false;
try {
  task = await openSpace();
  const page = await ensurePage(task);
  await page.goto(INPUT.searchUrl, { timeout: 45000 });
  await humanPause(page, 2200, 3800);
  const guard = await inspectUpworkGuard(page);
  if (guard.blocked) {
    handedOff = true;
    await task.handOff();
    emit({ ok: false, risk: guard, items: [] });
    return;
  }
  await page.waitForSelector('article[data-test="JobTile"], [data-test="job-tile-list"] article, a[href*="/jobs/"]', { timeout: 15000 }).catch(() => {});
  await gentleScroll(page, INPUT.scrollSteps, "browse Upwork job listings");
  const guardAfter = await inspectUpworkGuard(page);
  if (guardAfter.blocked) {
    handedOff = true;
    await task.handOff();
    emit({ ok: false, risk: guardAfter, items: [] });
    return;
  }
  const items = await page.evaluate((limit) => {
    const cards = Array.from(document.querySelectorAll('article[data-test="JobTile"], [data-test="job-tile-list"] > article, [data-test="job-tile-list"] > section'));
    const out = [];
    for (const card of cards.slice(0, limit)) {
      const link = card.querySelector('a[data-test*="job-tile-title-link"], h2 a, a[href*="/jobs/"]');
      const title = (link?.textContent || card.querySelector("h2, h3")?.textContent || "").trim();
      const href = link?.getAttribute("href") || "";
      const absUrl = href.startsWith("http") ? href : href ? "https://www.upwork.com" + href : "";
      const idMatch = href.match(/~([0-9a-zA-Z]+)/);
      const jobType = (card.querySelector('[data-test="job-type-label"]')?.textContent || "").trim();
      const budgetRaw = (card.querySelector('[data-test="is-fixed-price"], [data-test="budget"], [data-test="job-type-label"]')?.textContent || "").replace(/\\s+/g, " ").trim();
      const posted = (card.querySelector('[data-test="job-pubilshed-date"], [data-test="job-published-date"], small')?.textContent || "").replace(/\\s+/g, " ").trim();
      const desc = (card.querySelector('[data-test="UpCLineClamp JobDescription"], [data-test="job-description-text"], p')?.textContent || "").replace(/\\s+/g, " ").trim();
      const skills = Array.from(card.querySelectorAll('[data-test="token"], [data-test="attr-item"]')).map((el) => (el.textContent || "").trim()).filter(Boolean).slice(0, 12);
      const clientBits = [
        card.querySelector('[data-test="payment-verified"]')?.textContent?.trim(),
        card.querySelector('[data-test="total-spent"]')?.textContent?.trim(),
        card.querySelector('[data-test="location"]')?.textContent?.trim(),
      ].filter(Boolean);
      const fullText = (card.textContent || "").replace(/\\s+/g, " ").trim();
      if (!title) continue;
      out.push({
        job_id: idMatch?.[1] || card.getAttribute("data-ev-job-uid") || "",
        title,
        url: absUrl,
        job_type: jobType,
        budget: budgetRaw || fullText.slice(0, 260),
        posted,
        client_info: clientBits.join(" · "),
        skills,
        description: desc || fullText.slice(0, 1000),
      });
    }
    return out;
  }, INPUT.maxItems);
  emit({ ok: true, items });
} catch (err) {
  emit({ ok: false, items: [], error: err instanceof Error ? err.message : String(err) });
} finally {
  if (task && !handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
`;

    const scanRes = await runEgoBrowserScript<UpworkScriptResult>(script, {
      binary,
      timeoutMs: 120_000,
      quitAfter: cfg.global_limits.quit_app_after_task,
    });

    if (scanRes.risk?.blocked) {
      result.circuit_tripped = true;
      result.error = await tripUpworkCircuit(store, scanRes.risk, hooks);
      result.finished_at = new Date().toISOString();
      store.recordRuleRun(result);
      return result;
    }

    if (!scanRes.ok) {
      result.error = scanRes.error ?? "Upwork Ego Lite search failed";
      result.finished_at = new Date().toISOString();
      store.recordRuleRun(result);
      return result;
    }

    const cards = scanRes.items ?? [];
    result.fetched = cards.length;

    const minHourly = rule.min_hourly_usd ?? rule.hard_filter?.min_hourly_usd;
    const minFixed = rule.min_fixed_usd ?? rule.hard_filter?.min_fixed_usd;
    const allowUndisclosed = rule.hard_filter?.allow_undisclosed_budget ?? true;

    for (const card of cards) {
      if (!card.title) {
        result.deadlettered += 1;
        store.recordDeadletter("upwork_ego_lite", rule.id, card, "Missing title");
        continue;
      }

      const budget = parseProjectBudget(`${card.budget} ${card.job_type} ${card.title} ${card.description}`);
      const hasBudget = Boolean(budget.hourlyUsd || budget.fixedUsd);
      if (!hasBudget && !allowUndisclosed) continue;
      if (budget.hourlyUsd && minHourly !== undefined && budget.hourlyUsd.max < minHourly) continue;
      if (!budget.hourlyUsd && budget.fixedUsd && minFixed !== undefined && budget.fixedUsd.max < minFixed) continue;

      const lead: RawLeadInput = {
        provider: "upwork_ego_lite",
        rule_id: rule.id,
        track: rule.track,
        priority: rule.priority,
        source_job_id: `upwork:${card.job_id || shortHash(`${card.title}:${card.url}`, 12)}`,
        company: card.client_info ? `Upwork Client (${card.client_info.slice(0, 48)})` : "Upwork Client",
        title: card.title,
        city: "Remote (Global)",
        salary: budget.summary || card.job_type || "",
        job_type: /hourly/i.test(`${card.job_type} ${card.budget}`) ? "Hourly Contract" : "Fixed-Price Project",
        url: card.url,
        description: [
          `Source: Upwork (Ego Lite)`,
          card.job_type ? `Type: ${card.job_type}` : "",
          budget.summary ? `Budget: ${budget.summary}` : "",
          card.posted ? `Posted: ${card.posted}` : "",
          card.client_info ? `Client: ${card.client_info}` : "",
          card.skills.length ? `Skills: ${card.skills.join(", ")}` : "",
          "",
          card.description,
        ]
          .filter(Boolean)
          .join("\n"),
        tags: ["source:upwork_ego_lite", "side_hustle", "global"],
      };

      const outcome = store.ingestLead(lead);
      if (outcome.action === "ingested") result.ingested += 1;
      else if (outcome.action === "cross_merged") result.cross_merged += 1;
      else result.deduped += 1;
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }

  result.finished_at = new Date().toISOString();
  store.recordRuleRun(result);
  store.emitActivity({
    type: "ingest",
    provider: "upwork_ego_lite",
    rule_id: rule.id,
    message: `Upwork Ego Lite [${rule.id}]: fetched ${result.fetched}, ingested ${result.ingested}, deduped ${result.deduped}${result.error ? ` (${result.error})` : ""}`,
  });
  return result;
}
