import { parseSalaryBoundsK, shortHash } from "../core/simhash.js";
import type { RadarStore } from "../core/store.js";
import type {
  BossChatFilter,
  BossRule,
  ConversationMessage,
  ProvidersConfig,
  RawLeadInput,
  RuleRunResult,
} from "../core/types.js";
import {
  checkEgoBrowserHealth,
  egoCommonPreludeJs,
  runEgoBrowserScript,
  type EgoBrowserRuntimeInfo,
} from "./egoBase.js";

export type { EgoBrowserRuntimeInfo };

const TASK_SPACE_NAME = "opportunity-radar-boss";

const BOSS_CITY_CODES: Record<string, string> = {
  全国: "100010000",
  北京: "101010100",
  上海: "101020100",
  广州: "101280100",
  深圳: "101280600",
  杭州: "101210100",
  南京: "101190100",
  苏州: "101190400",
  成都: "101270100",
  武汉: "101200100",
  西安: "101110100",
  重庆: "101040100",
  长沙: "101250100",
  厦门: "101230200",
  天津: "101030100",
  郑州: "101180100",
  合肥: "101220100",
  青岛: "101120200",
  宁波: "101210400",
  珠海: "101280700",
};

type BossEgoConfig = ProvidersConfig["providers"]["boss_ego_lite"];

export type BossInteractiveAction =
  | "greet"
  | "send_message"
  | "send_image"
  | "send_resume"
  | "exchange_wechat"
  | "sync_chat";

export interface BossRiskDetection {
  blocked: boolean;
  code?: "AUTH_REQUIRED" | "CAPTCHA_REQUIRED" | "SECURITY_CHECK" | "ENVIRONMENT_RISK";
  message?: string;
  recovery_action?: string;
}

export interface ExtractedBossJobDesc {
  title?: string;
  company?: string;
  city?: string;
  salary?: string;
  experience?: string;
  education?: string;
  stage?: string;
  content?: string;
  bottomText?: string;
  jobSecurityId?: string;
  jid?: string;
}

export interface ExtractedBossChatData {
  messages: Array<Omit<ConversationMessage, "id" | "ts"> & { ts?: string }>;
  jobDesc?: ExtractedBossJobDesc;
}

function resolveEgoBin(cfg?: BossEgoConfig): string {
  return cfg?.ego_binary?.trim() || "ego-browser";
}

export function isBossProviderId(provider?: string | null): boolean {
  return provider === "boss_ego_lite" || provider === "boss_agent_cli";
}

export function hasBossProvider(providers?: string[] | null): boolean {
  return Array.isArray(providers) && providers.some((p) => isBossProviderId(p));
}

/**
 * Decodes BOSS Zhipin's custom PUA salary webfont glyphs (U+E031..U+E03A -> '0'..'9').
 */
export function decodeBossSalaryGlyphs(raw?: string): string {
  if (!raw) return "";
  return raw.replace(/[\uE031-\uE03A]/g, (ch) => String(ch.charCodeAt(0) - 0xe031));
}

export function buildBossSearchUrl(rule: Pick<BossRule, "query" | "city" | "url" | "job_type">): string {
  if (rule.url?.trim()) return rule.url.trim();
  const params = new URLSearchParams();
  if (rule.query?.trim()) params.set("query", rule.query.trim());
  const city = rule.city?.trim();
  if (city) {
    params.set("city", BOSS_CITY_CODES[city] ?? "100010000");
  }
  if (rule.job_type === "part_time") {
    params.set("jobType", "1903");
  } else if (rule.job_type === "full_time") {
    params.set("jobType", "1901");
  }
  return `https://www.zhipin.com/web/geek/jobs?${params.toString()}`;
}

export function buildBossDetailUrl(jobId?: string, securityId?: string, fallbackUrl?: string): string {
  if (fallbackUrl && /^https:\/\/www\.zhipin\.com\/job_detail\//.test(fallbackUrl)) {
    return fallbackUrl;
  }
  if (jobId && !jobId.startsWith("chat:")) {
    const sec = securityId ? `?securityId=${encodeURIComponent(securityId)}` : "";
    return `https://www.zhipin.com/job_detail/${encodeURIComponent(jobId)}.html${sec}`;
  }
  return fallbackUrl?.trim() || "";
}

/**
 * Inspects a BOSS page URL/title/visible text snippet for login walls, CAPTCHAs,
 * or risk-control notices. Never attempts to solve or bypass any verification gate.
 */
export function detectBossRiskOrAuthState(input: {
  url?: string;
  title?: string;
  text?: string;
}): BossRiskDetection {
  const url = String(input.url ?? "").toLowerCase();
  const title = String(input.title ?? "").toLowerCase();
  const text = String(input.text ?? "");
  const combined = `${url}\n${title}\n${text.slice(0, 4000)}`;

  if (
    url.includes("/web/user/") ||
    url.includes("/user/login") ||
    url.includes("passport.zhipin.com") ||
    title.includes("登录")
  ) {
    return {
      blocked: true,
      code: "AUTH_REQUIRED",
      message: "BOSS 直聘当前未登录或登录态已过期，已停止自动化操作。",
      recovery_action: "请在 Ego Lite 中打开 BOSS 直聘完成登录后，点击「重置熔断」再恢复任务。",
    };
  }

  if (
    url.includes("verify-slider") ||
    url.includes("safe/verify") ||
    url.includes("captcha") ||
    /请进行安全验证|滑动验证|点击完成验证|图形验证码|人机验证|行为验证/.test(combined)
  ) {
    return {
      blocked: true,
      code: "CAPTCHA_REQUIRED",
      message: "检测到 BOSS 直聘安全验证 / 人机验证，已立即停止并移交人工处理。",
      recovery_action: "请在 Ego Lite 的 BOSS 官方页面手动完成验证，确认页面恢复正常后重置熔断。",
    };
  }

  if (
    url.includes("web/common/error") ||
    url.includes("sec-check") ||
    /异常访问|当前环境存在风险|访问过于频繁|账户异常|安全风险|系统繁忙.*请稍后再试/.test(combined)
  ) {
    return {
      blocked: true,
      code: "ENVIRONMENT_RISK",
      message: "检测到 BOSS 直聘访问环境或风控提示，已停止自动化访问并开启熔断。",
      recovery_action: "请在 Ego Lite 的 BOSS 官方页面人工确认状态恢复正常后，再点击「重置熔断」。",
    };
  }

  return { blocked: false };
}

export function isBossDescriptionTruncated(text: string): boolean {
  const s = (text ?? "").trim();
  if (!s) return true;
  if (s.length < 220) return true;
  if (/(\.{3}|…)\s*$/.test(s)) return true;
  if (/\n\s*1\.\s*(\.{3}|…)/.test(s)) return true;
  if (s.length < 520 && !/[。！？.!?）)）】】"”'\w]$/.test(s)) return true;
  if (s.length < 520 && /[，、；：（(【]\s*$/.test(s)) return true;
  return false;
}

function buildBossHeaderLines(existingDesc: string): string[] {
  const lines = existingDesc.split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    if (
      /^(Source|Recruiter|Last Active|Latest Message|Requirements|Company Meta|Address|Skills|Welfare|Boss Active):\s/.test(
        line.trim(),
      )
    ) {
      kept.push(line.trim());
    } else if (kept.length > 0 && line.trim() === "") {
      break;
    } else if (kept.length === 0) {
      break;
    }
  }
  return kept;
}

function mergeBossMetaHeader(baseLines: string[], extraLines: string[]): string[] {
  const seenKeys = new Set<string>();
  const out: string[] = [];
  for (const line of [...baseLines, ...extraLines]) {
    const t = line.trim();
    if (!t) continue;
    const key = t.split(":")[0]?.toLowerCase() ?? t;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    out.push(t);
  }
  return out;
}

function parseActiveDays(raw?: string): number | undefined {
  if (!raw) return undefined;
  const s = raw.toLowerCase();
  if (s.includes("在线") || s.includes("刚刚") || s.includes("online") || s.includes("今日") || s.includes("today")) {
    return 0;
  }
  if (s.includes("昨日") || s.includes("yesterday")) return 1;
  if (s.includes("3日") || s.includes("3d")) return 3;
  if (s.includes("本周") || s.includes("week") || s.includes("7日")) return 7;
  if (s.includes("2周") || s.includes("半月")) return 14;
  if (s.includes("本月") || s.includes("month")) return 30;
  if (s.includes("半年")) return 180;
  return undefined;
}

/**
 * Normalizes raw messages (from DOM extraction or structured chat cards) into conversation turns
 * (`me` vs `recruiter`) and extracts embedded Boss job-card metadata (`body.jobDesc`) when present.
 */
export function extractBossChatMessagesAndJob(rawMsgs: Array<Record<string, unknown>>): ExtractedBossChatData {
  const messages: Array<Omit<ConversationMessage, "id" | "ts"> & { ts?: string }> = [];
  let jobDesc: ExtractedBossJobDesc | undefined;

  for (const m of rawMsgs) {
    const bodyObj = m.body && typeof m.body === "object" ? (m.body as Record<string, unknown>) : undefined;
    const rawJobDesc =
      bodyObj?.jobDesc && typeof bodyObj.jobDesc === "object"
        ? (bodyObj.jobDesc as Record<string, unknown>)
        : undefined;

    if (rawJobDesc && !jobDesc) {
      const appUrl = String(rawJobDesc.url ?? "");
      const secMatch = appUrl.match(/[?&]securityId=([^&]+)/);
      const jidMatch = appUrl.match(/[?&]jid=([^&]+)/);
      jobDesc = {
        title: String(rawJobDesc.title ?? "").trim() || undefined,
        company: String(rawJobDesc.company ?? "").trim() || undefined,
        city: String(rawJobDesc.city ?? "").trim() || undefined,
        salary: String(rawJobDesc.salary ?? "").trim() || undefined,
        experience: String(rawJobDesc.experience ?? "").trim() || undefined,
        education: String(rawJobDesc.education ?? "").trim() || undefined,
        stage: String(rawJobDesc.stage ?? "").trim() || undefined,
        content: String(rawJobDesc.content ?? "").trim() || undefined,
        bottomText: String(rawJobDesc.bottomText ?? "").trim() || undefined,
        jobSecurityId: secMatch?.[1] ? decodeURIComponent(secMatch[1]) : undefined,
        jid: jidMatch?.[1] || (rawJobDesc.jobId ? String(rawJobDesc.jobId) : undefined),
      };
    }

    const fromField = String(m.from ?? "").trim();
    const isSelf =
      fromField === "我" ||
      fromField === "self" ||
      Boolean(m.is_self ?? m.from_me ?? m.sender === "me");
    const role: ConversationMessage["role"] = isSelf ? "me" : "recruiter";

    const tsNum = typeof m.timestamp === "number" ? m.timestamp : undefined;
    const ts =
      tsNum && tsNum > 946_684_800_000
        ? new Date(tsNum).toISOString()
        : typeof m.ts === "string"
          ? m.ts
          : undefined;

    const rawTextField =
      typeof m.text === "string"
        ? m.text
        : typeof m.content === "string"
          ? m.content
          : typeof m.body === "string"
            ? m.body
            : "";
    const text = rawTextField.trim();
    const msgType = String(m.type ?? "").trim();

    if (text) {
      messages.push({ role, channel: "boss", content: text, ts });
    } else if (msgType === "招呼" && rawJobDesc) {
      const label =
        String(rawJobDesc.bottomText ?? "").trim() ||
        `职位卡片：${String(rawJobDesc.title ?? "发起沟通")}`;
      messages.push({ role, channel: "boss", content: `【Boss打招呼】${label}`, ts });
    } else if (msgType === "简历") {
      messages.push({ role, channel: "boss", content: "[简历卡片]", ts });
    }
  }

  return { messages, jobDesc };
}

/**
 * Evaluates whether a chat inbox row matches the configured `chat_filter` rule.
 */
export function shouldIncludeBossChatItem(
  item: Record<string, unknown>,
  filter?: BossChatFilter,
): boolean {
  const raw = item.raw && typeof item.raw === "object" ? (item.raw as Record<string, unknown>) : undefined;
  const unread = Number(item.unread ?? raw?.unreadMsgCount ?? 0) || 0;
  const initiatedBy = String(item.initiated_by ?? "").trim();
  const lastMsgInfo =
    raw?.lastMessageInfo && typeof raw.lastMessageInfo === "object"
      ? (raw.lastMessageInfo as Record<string, unknown>)
      : undefined;
  const friendUid = item.uid ?? raw?.uid;
  const lastFromBoss = Boolean(
    item.last_from_boss ??
      (lastMsgInfo &&
        friendUid !== undefined &&
        friendUid !== "" &&
        String(lastMsgInfo.fromId ?? "") === String(friendUid)),
  );

  if (filter?.initiated_by === "boss" && initiatedBy && initiatedBy !== "对方主动") {
    return false;
  }
  if (filter?.initiated_by === "me" && initiatedBy && initiatedBy !== "我主动") {
    return false;
  }

  if (filter?.awaiting_reply) {
    return unread > 0 || lastFromBoss;
  }

  const unreadOnly = filter?.unread_only ?? true;
  if (unreadOnly) {
    return unread > 0;
  }

  const lastMsg = String(item.last_msg ?? "").trim();
  return unread > 0 || initiatedBy === "对方主动" || Boolean(lastMsg && lastMsg !== "-");
}

export async function checkBossEgoLiteHealth(cfg?: BossEgoConfig): Promise<EgoBrowserRuntimeInfo> {
  return checkEgoBrowserHealth(resolveEgoBin(cfg));
}

// Reusable in-script helpers for human-like pacing and non-evasive risk detection.
function egoPreludeJs(payload: Record<string, unknown>, minDelayMs: number, maxDelayMs: number): string {
  return `
${egoCommonPreludeJs(TASK_SPACE_NAME, payload, minDelayMs, maxDelayMs)}
const inspectPageGuard = async (page) => {
  const url = String((await page.url()) || "");
  const title = String((await page.title()) || "");
  const bodySnippet = await page.evaluate(() => (document.body?.innerText || "").slice(0, 3500)).catch(() => "");
  const lowerUrl = url.toLowerCase();
  const lowerTitle = title.toLowerCase();
  const combined = lowerUrl + "\\n" + lowerTitle + "\\n" + bodySnippet;
  if (lowerUrl.includes("/web/user/") || lowerUrl.includes("/user/login") || lowerUrl.includes("passport.zhipin.com") || lowerTitle.includes("登录")) {
    return { blocked: true, code: "AUTH_REQUIRED", url, title, message: "BOSS 直聘当前未登录或登录态已过期，已停止自动化操作。" };
  }
  if (lowerUrl.includes("verify-slider") || lowerUrl.includes("safe/verify") || lowerUrl.includes("captcha") || /请进行安全验证|滑动验证|点击完成验证|图形验证码|人机验证|行为验证/.test(combined)) {
    return { blocked: true, code: "CAPTCHA_REQUIRED", url, title, message: "检测到 BOSS 直聘安全验证 / 人机验证，已立即停止并移交人工处理。" };
  }
  if (lowerUrl.includes("web/common/error") || lowerUrl.includes("sec-check") || /异常访问|当前环境存在风险|访问过于频繁|账户异常|安全风险|系统繁忙.*请稍后再试/.test(combined)) {
    return { blocked: true, code: "ENVIRONMENT_RISK", url, title, message: "检测到 BOSS 直聘访问环境或风控提示，已停止自动化访问并开启熔断。" };
  }
  return { blocked: false, url, title };
};
`;
}

function getBossEgoConfig(store: RadarStore): BossEgoConfig {
  return store.config.loadProvidersConfig().providers.boss_ego_lite;
}

function tripBossCircuit(
  store: RadarStore,
  risk: { code?: string; message?: string; recovery_action?: string },
  hooks?: { onCircuitTripped?: (reason: string, recoveryAction?: string) => Promise<void> },
): Promise<string> {
  const errMsg = `[${risk.code || "ENVIRONMENT_RISK"}] ${risk.message || "BOSS 页面触发人工验证或登录拦截"}`;
  const recovery =
    risk.recovery_action ||
    "请在 Ego Lite 的 BOSS 直聘官方页面人工处理登录或验证，确认正常后再点击「重置熔断」。";
  store.openCircuit("boss_ego_lite", errMsg, recovery);
  return (hooks?.onCircuitTripped?.(errMsg, recovery).catch(() => {}) ?? Promise.resolve()).then(
    () => errMsg,
  );
}

interface RawSearchCard {
  job_id: string;
  security_id: string;
  lid: string;
  title: string;
  company: string;
  city: string;
  salary: string;
  experience: string;
  education: string;
  boss_name: string;
  boss_title: string;
  boss_active: string;
  welfare: string[];
  skills: string[];
  url: string;
  snippet: string;
}

interface EgoSearchScriptResult {
  ok: boolean;
  risk?: { blocked: boolean; code: string; message: string; url?: string; title?: string };
  items: RawSearchCard[];
  error?: string;
}

interface EgoDetailItemResult {
  id: string;
  ok: boolean;
  risk?: { blocked: boolean; code: string; message: string };
  full_jd?: string;
  address?: string;
  boss_active?: string;
  company_meta?: string;
  skills?: string[];
  error?: string;
}

interface EgoChatRow {
  uid: string;
  security_id: string;
  job_id: string;
  name: string;
  boss_title: string;
  company: string;
  job_title: string;
  salary: string;
  city: string;
  unread: number;
  last_msg: string;
  last_time: string;
  last_from_boss: boolean;
  initiated_by: string;
  messages: Array<{ role: "me" | "recruiter"; text: string; ts?: string }>;
  job_desc?: string;
}

interface EgoChatScriptResult {
  ok: boolean;
  risk?: { blocked: boolean; code: string; message: string };
  items: EgoChatRow[];
  error?: string;
}

export async function runBossEgoRule(
  rule: BossRule,
  store: RadarStore,
  hooks?: {
    onCircuitTripped?: (reason: string, recoveryAction?: string) => Promise<void>;
  },
): Promise<RuleRunResult> {
  if (rule.source_mode === "chat_inbox") {
    return runBossEgoChatInboxRule(rule, store, hooks);
  }

  const startedAt = new Date().toISOString();
  const result: RuleRunResult = {
    provider: "boss_ego_lite",
    rule_id: rule.id,
    started_at: startedAt,
    finished_at: startedAt,
    fetched: 0,
    ingested: 0,
    deduped: 0,
    cross_merged: 0,
    deadlettered: 0,
  };

  if (store.isCircuitOpen("boss_ego_lite")) {
    const circuit = store.getProviderState().circuits["boss_ego_lite"];
    result.circuit_tripped = true;
    result.error = `Circuit breaker OPEN: ${circuit?.reason ?? "auth/risk halt"}. 请在 Ego Lite 的 BOSS 官方页面确认状态正常后重置熔断。`;
    result.finished_at = new Date().toISOString();
    store.recordRuleRun(result);
    return result;
  }

  const cfg = getBossEgoConfig(store);
  const binary = resolveEgoBin(cfg);
  const health = await checkBossEgoLiteHealth(cfg);
  if (!health.available) {
    result.error = `ego-browser 未就绪（${binary}）: ${health.error ?? "not found"}`;
    result.finished_at = new Date().toISOString();
    store.recordRuleRun(result);
    return result;
  }

  const [jitterMin, jitterMax] = cfg.global_limits.jitter_sec;
  const searchUrl = buildBossSearchUrl(rule);
  const scrollSteps = Math.max(2, Math.min(8, cfg.global_limits.scroll_steps ?? 4));
  const maxItems = Math.max(1, rule.max_items || 12);

  try {
    const script = `
${egoPreludeJs({ searchUrl, maxItems, scrollSteps }, Math.max(1200, jitterMin * 250), Math.max(2400, jitterMax * 250))}
let task;
let handedOff = false;
try {
  task = await openSpace();
  const page = await ensurePage(task);
  await page.goto(INPUT.searchUrl, { timeout: 45000 });
  await humanPause(page, 1800, 3200);
  const guard = await inspectPageGuard(page);
  if (guard.blocked) {
    handedOff = true;
    await task.handOff();
    emit({ ok: false, risk: guard, items: [] });
    return;
  }
  await page.waitForSelector(".job-card-wrapper, .job-card-box, .rec-job-list li", { timeout: 15000 }).catch(() => {});
  await gentleScroll(page, INPUT.scrollSteps, "browse job search results");
  const guardAfter = await inspectPageGuard(page);
  if (guardAfter.blocked) {
    handedOff = true;
    await task.handOff();
    emit({ ok: false, risk: guardAfter, items: [] });
    return;
  }
  const items = await page.evaluate((limit) => {
    const cards = Array.from(document.querySelectorAll(".job-card-wrapper, .job-card-box, .rec-job-list > li"));
    const out = [];
    for (const card of cards.slice(0, limit)) {
      const link = card.querySelector("a[href*='/job_detail/']");
      const href = link?.getAttribute("href") || "";
      const absUrl = href.startsWith("http") ? href : href ? "https://www.zhipin.com" + href : "";
      const idMatch = href.match(/job_detail\\/([^.?/]+)\\.html/);
      const secMatch = href.match(/[?&]securityId=([^&]+)/);
      const lidMatch = href.match(/[?&]lid=([^&]+)/);
      const title = (card.querySelector(".job-name")?.textContent || "").trim();
      const company = (card.querySelector(".company-name a, .company-name, .job-card-footer .boss-name, .boss-info .boss-name")?.textContent || "").trim();
      const salaryRaw = (card.querySelector(".salary, .job-salary")?.textContent || "").trim();
      const salary = salaryRaw.replace(/[\\uE031-\\uE03A]/g, (ch) => String(ch.charCodeAt(0) - 0xe031));
      const city = (card.querySelector(".job-area, .job-area-wrapper, .company-location")?.textContent || "").trim();
      const tags = Array.from(card.querySelectorAll(".tag-list li, .job-tag-list li")).map((el) => (el.textContent || "").trim()).filter(Boolean);
      const welfare = (card.querySelector(".info-desc")?.textContent || "").trim().split(/[，,、\\s]+/).filter(Boolean);
      const bossRaw = (card.querySelector(".info-public")?.textContent || "").trim();
      const bossName = (card.querySelector(".info-public em, .info-public .boss-name")?.textContent || bossRaw.split(/\\s+/)[0] || "").trim();
      const bossTitle = bossRaw.replace(bossName, "").trim();
      const activeText = (card.querySelector(".boss-online-tag, .boss-active-time")?.textContent || "").trim() || (card.querySelector(".boss-online-icon") ? "当前在线" : "");
      const snippet = (card.textContent || "").replace(/[\\uE031-\\uE03A]/g, (ch) => String(ch.charCodeAt(0) - 0xe031)).replace(/\\s+/g, " ").trim().slice(0, 600);
      if (!title && !company) continue;
      out.push({
        job_id: idMatch?.[1] || "",
        security_id: secMatch?.[1] ? decodeURIComponent(secMatch[1]) : "",
        lid: lidMatch?.[1] ? decodeURIComponent(lidMatch[1]) : "",
        title,
        company,
        city,
        salary,
        experience: tags[0] || "",
        education: tags[1] || "",
        boss_name: bossName,
        boss_title: bossTitle,
        boss_active: activeText,
        welfare,
        skills: tags.slice(2),
        url: absUrl,
        snippet,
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

    const scanRes = await runEgoBrowserScript<EgoSearchScriptResult>(script, {
      binary,
      timeoutMs: 120_000,
      quitAfter: cfg.global_limits.quit_app_after_task,
    });

    if (scanRes.risk?.blocked) {
      result.circuit_tripped = true;
      result.error = await tripBossCircuit(store, scanRes.risk, hooks);
      result.finished_at = new Date().toISOString();
      store.recordRuleRun(result);
      return result;
    }

    if (!scanRes.ok) {
      result.error = scanRes.error ?? "Ego Lite search failed";
      result.finished_at = new Date().toISOString();
      store.recordRuleRun(result);
      return result;
    }

    const rawItems = scanRes.items ?? [];
    result.fetched = rawItems.length;

    const maxDetailsPerDay = cfg.global_limits.max_details_per_day;
    const survivorsForDetail: Array<{ card: RawSearchCard; url: string }> = [];

    for (const item of rawItems) {
      if (!item.title || !item.company) {
        result.deadlettered += 1;
        store.recordDeadletter("boss_ego_lite", rule.id, item, "Missing title or company");
        continue;
      }

      const city = item.city || rule.city || "unspecified";
      const activeDays = parseActiveDays(item.boss_active);

      if (rule.hard_filter?.min_salary_k && item.salary) {
        const bounds = parseSalaryBoundsK(item.salary);
        if (bounds?.maxK !== undefined && bounds.maxK < rule.hard_filter.min_salary_k) {
          continue;
        }
      }
      if (
        rule.hard_filter?.max_hr_active_days !== undefined &&
        activeDays !== undefined &&
        activeDays > rule.hard_filter.max_hr_active_days
      ) {
        continue;
      }

      const descriptionLines = [
        item.boss_name ? `Recruiter: ${item.boss_name}${item.boss_title ? ` (${item.boss_title})` : ""}` : "",
        item.boss_active ? `Boss Active: ${item.boss_active}` : "",
        item.welfare.length > 0 ? `Welfare: ${item.welfare.join(", ")}` : "",
        item.experience || item.education ? `Requirements: ${[item.experience, item.education].filter(Boolean).join(" · ")}` : "",
        item.skills.length > 0 ? `Skills: ${item.skills.join(", ")}` : "",
        "",
        item.snippet || `${item.company} — ${item.title}`,
      ].filter((line, idx, arr) => line !== "" || (idx > 0 && arr[idx - 1] !== ""));

      const lead: RawLeadInput = {
        provider: "boss_ego_lite",
        rule_id: rule.id,
        track: rule.track,
        priority: rule.priority,
        source_job_id: item.job_id || shortHash(`${item.company}:${item.title}:${city}`, 12),
        company: item.company,
        title: item.title,
        city,
        salary: item.salary,
        url: item.url,
        description: descriptionLines.join("\n").trim(),
        tags: ["source:boss_ego_lite"],
        boss_meta: {
          source_kind: "job_search",
          job_id: item.job_id || undefined,
          security_id: item.security_id || undefined,
          lid: item.lid || undefined,
          boss_name: item.boss_name || undefined,
          boss_title: item.boss_title || undefined,
        },
        hr_active_days: activeDays,
        raw_meta: item.welfare.length > 0 ? { welfare_tags: item.welfare } : undefined,
      };

      const ingest = store.ingestLead(lead);
      if (ingest.action === "ingested") {
        result.ingested += 1;
        const detailUrl = buildBossDetailUrl(item.job_id, item.security_id, item.url);
        if (detailUrl && store.getDailyCount("boss_detail") + survivorsForDetail.length < maxDetailsPerDay) {
          survivorsForDetail.push({ card: item, url: detailUrl });
        }
      } else if (ingest.action === "cross_merged") {
        result.cross_merged += 1;
      } else {
        result.deduped += 1;
      }
    }

    // Phase 2: deferred detail visits in the same Ego Lite session with human jitter, capped by daily budget.
    if (survivorsForDetail.length > 0 && !store.isCircuitOpen("boss_ego_lite")) {
      const detailTargets = survivorsForDetail.map((s) => ({
        id: s.card.job_id || shortHash(`${s.card.company}:${s.card.title}:${s.card.city}`, 12),
        url: s.url,
        company: s.card.company,
        title: s.card.title,
      }));
      const detailRes = await fetchBossDetailsViaEgo(store, detailTargets, {
        maxPerBatch: Math.min(4, Math.max(0, maxDetailsPerDay - store.getDailyCount("boss_detail"))),
      });
      if (detailRes.risk?.blocked) {
        result.circuit_tripped = true;
        result.error = await tripBossCircuit(store, detailRes.risk, hooks);
      } else {
        for (const d of detailRes.items) {
          if (!d.ok || !d.full_jd) continue;
          const match = store.listAll().find(
            (r) =>
              isBossProviderId(r.frontmatter.provider) &&
              (r.frontmatter.boss_meta?.job_id === d.id || r.frontmatter.source_job_id === d.id),
          );
          if (!match) continue;
          applyFullJdToRecord(store, match.frontmatter.id, d);
        }
      }
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }

  result.finished_at = new Date().toISOString();
  store.recordRuleRun(result);
  store.emitActivity({
    type: "ingest",
    provider: "boss_ego_lite",
    rule_id: rule.id,
    message: `Ego Lite [${rule.id}]: fetched ${result.fetched}, ingested ${result.ingested}, cross-merged ${result.cross_merged}${result.error ? ` (${result.error})` : ""}`,
  });
  return result;
}

async function fetchBossDetailsViaEgo(
  store: RadarStore,
  targets: Array<{ id: string; url: string }>,
  opts?: { maxPerBatch?: number; bypassDailyCap?: boolean },
): Promise<{
  ok: boolean;
  risk?: { blocked: boolean; code: string; message: string };
  items: EgoDetailItemResult[];
}> {
  const cfg = getBossEgoConfig(store);
  const binary = resolveEgoBin(cfg);
  const [jitterMin, jitterMax] = cfg.global_limits.jitter_sec;
  const remainingDaily = opts?.bypassDailyCap
    ? targets.length
    : Math.max(0, cfg.global_limits.max_details_per_day - store.getDailyCount("boss_detail"));
  const cap = Math.min(targets.length, opts?.maxPerBatch ?? remainingDaily, remainingDaily);
  const batch = targets.slice(0, cap);
  if (batch.length === 0) {
    return { ok: true, items: [] };
  }

  const script = `
${egoPreludeJs({ batch }, Math.max(2000, jitterMin * 1000), Math.max(3000, jitterMax * 1000))}
let task;
let handedOff = false;
const results = [];
try {
  task = await openSpace();
  const page = await ensurePage(task);
  for (let i = 0; i < INPUT.batch.length; i++) {
    const t = INPUT.batch[i];
    if (i > 0) await humanPause(page);
    await page.goto(t.url, { timeout: 45000 });
    await humanPause(page, 1800, 3200);
    const guard = await inspectPageGuard(page);
    if (guard.blocked) {
      handedOff = true;
      await task.handOff();
      emit({ ok: false, risk: guard, items: results });
      return;
    }
    await gentleScroll(page, 2, "read job detail naturally");
    const detail = await page.evaluate(() => {
      const fullJd = (document.querySelector(".job-sec-text, .job-detail-section .text")?.textContent || "").trim();
      const address = (document.querySelector(".location-address")?.textContent || "").trim();
      const bossActive = (document.querySelector(".boss-active-time, .boss-online-tag")?.textContent || "").trim();
      const companyMeta = (document.querySelector(".sider-company, .job-sec-company")?.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 260);
      const skills = Array.from(document.querySelectorAll(".job-keyword-list li")).map((el) => (el.textContent || "").trim()).filter(Boolean);
      return { full_jd: fullJd, address, boss_active: bossActive, company_meta: companyMeta, skills };
    });
    results.push({ id: t.id, ok: Boolean(detail.full_jd), ...detail });
  }
  emit({ ok: true, items: results });
} catch (err) {
  emit({ ok: false, items: results, error: err instanceof Error ? err.message : String(err) });
} finally {
  if (task && !handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
`;

  const res = await runEgoBrowserScript<{
    ok: boolean;
    risk?: { blocked: boolean; code: string; message: string };
    items: EgoDetailItemResult[];
  }>(script, {
    binary,
    timeoutMs: Math.max(120_000, batch.length * 40_000),
    quitAfter: cfg.global_limits.quit_app_after_task,
  });

  const visited = (res.items ?? []).length;
  if (visited > 0) store.incrementDailyCount("boss_detail", visited);
  return res;
}

function applyFullJdToRecord(store: RadarStore, opportunityId: string, d: EgoDetailItemResult): number {
  const rec = store.get(opportunityId);
  if (!rec || !d.full_jd) return 0;
  const existingHeaders = buildBossHeaderLines(rec.sections.description);
  const extraHeaders = [
    d.boss_active ? `Boss Active: ${d.boss_active.trim()}` : "",
    d.address ? `Address: ${d.address.trim()}` : "",
    d.company_meta ? `Company Meta: ${d.company_meta.trim()}` : "",
    Array.isArray(d.skills) && d.skills.length > 0 ? `Skills: ${d.skills.filter(Boolean).join(", ")}` : "",
  ].filter(Boolean);
  const mergedHeaders = mergeBossMetaHeader(existingHeaders, extraHeaders);
  rec.sections.description = [...mergedHeaders, ...(mergedHeaders.length ? [""] : []), d.full_jd.trim()].join("\n");
  if (!rec.frontmatter.tags.includes("boss:full_jd")) rec.frontmatter.tags.push("boss:full_jd");
  rec.frontmatter.updated_at = new Date().toISOString();
  store.saveRecord(rec);
  store.emitActivity({
    type: "ingest",
    opportunity_id: opportunityId,
    provider: "boss_ego_lite",
    message: `已通过 Ego Lite 补全 Boss 完整 JD (${d.full_jd.length} 字符): ${rec.frontmatter.company} — ${rec.frontmatter.title}`,
  });
  return d.full_jd.length;
}

const EXTRACT_CHAT_DETAIL_FN = `
const extractChatDetail = async (page) => {
  return page.evaluate(() => {
    const msgNodes = Array.from(document.querySelectorAll(".chat-message li.message-item, .message-item"));
    const messages = [];
    for (const m of msgNodes.slice(-40)) {
      if (m.querySelector(".articles-center")) continue; // skip BOSS VIP promo cards
      const cls = String(m.className || "");
      const rawAll = (m.innerText || "").replace(/\\s+/g, " ").trim();
      if (!rawAll) continue;
      if (/竞争者PK情况|查看详细分析|牛人竞争力|置顶简历|简历刷新/.test(rawAll)) continue;

      const isSelf = cls.includes("myself") || cls.includes("self");
      const isSystem = cls.includes("item-system") || cls.includes("item-tip") || (!cls.includes("myself") && !cls.includes("friend"));
      const timeLabel = (m.querySelector(".item-time .time, .time")?.textContent || "").trim();

      // Detect structured BOSS cards (resume, wechat, position/greeting)
      const textSpan = (m.querySelector(".text-content, .message-text, .msg-text, .text p")?.textContent || "").trim();
      const cardTitle = (m.querySelector(".message-card-top-title, .card-title, .resume-title, .title")?.textContent || "").trim();
      const cardDesc = (m.querySelector(".message-card-top-text, .card-desc, .resume-name, .subtitle, .desc")?.textContent || "").trim();
      const imgEl = Array.from(m.querySelectorAll(".text img, .img-box img, img.tiny-img, img.msg-img")).find((img) => {
        if (img.closest(".figure")) return false;
        const src = String(img.getAttribute("src") || "");
        if (!src || /emoji|emotion|avatar|icon-/.test(src.toLowerCase())) return false;
        return true;
      });
      const imageUrl = imgEl ? String(imgEl.getAttribute("src") || "") : "";

      let content = "";
      let role = isSelf ? "me" : isSystem ? "system" : "recruiter";

      if (imageUrl && !textSpan) {
        content = "[图片]";
      } else if (m.querySelector("[class*='resume'], .item-resume") || /请求.*简历|想看.*简历|发送.*简历|附件简历/.test(cardTitle + " " + rawAll) && !textSpan) {
        const detail = [cardTitle, cardDesc].filter(Boolean).join(" · ") || rawAll.replace(timeLabel, "").trim();
        content = isSelf ? ("【简历卡片】" + (detail || "已发送我的简历")) : ("【求简历卡片】" + (detail || "对方请求查看你的简历"));
      } else if (/交换微信|微信号|同意.*微信|微信.*已发送/.test(cardTitle + " " + rawAll) && !textSpan) {
        const detail = [cardTitle, cardDesc].filter(Boolean).join(" · ") || rawAll.replace(timeLabel, "").trim();
        content = "【微信交换】" + detail;
      } else if (/向你发起的沟通|发起了沟通/.test(rawAll) && !textSpan) {
        content = "【Boss打招呼】" + rawAll.replace(timeLabel, "").trim();
      } else {
        content = textSpan || rawAll.replace(timeLabel, "").trim();
      }

      if (!content && !imageUrl) continue;
      messages.push({
        role,
        text: content || "[图片]",
        image_url: imageUrl || undefined,
        time_label: timeLabel || undefined,
      });
    }
    const posLink = document.querySelector(".chat-position-content a[href*='/job_detail/'], a[href*='/job_detail/']");
    const href = posLink?.getAttribute("href") || "";
    const idMatch = href.match(/job_detail\\/([^.?/]+)\\.html/);
    const secMatch = href.match(/[?&]securityId=([^&]+)/);
    const jobTitle = (document.querySelector(".chat-position-content .position-name, .position-content .position-name")?.textContent || "").trim();
    const salary = (document.querySelector(".chat-position-content .salary, .position-content .salary")?.textContent || "").trim();
    const city = (document.querySelector(".chat-position-content .city, .position-content .city")?.textContent || "").trim();
    const bossName = (document.querySelector(".base-info .name, .chat-user .name, .top-info .name")?.textContent || "").trim();
    const inspectToolbarBtn = (el) => {
      if (!el) return { found: false, enabled: undefined, reason: "" };
      const cls = String(el.className || "");
      const disabled = cls.includes("unable") || cls.includes("disabled") || el.hasAttribute("disabled");
      const reason = (el.getAttribute("aria-label") || el.getAttribute("title") || "").trim();
      return { found: true, enabled: !disabled, reason };
    };
    const resumeBtn = inspectToolbarBtn(document.querySelector('[d-c="62009"]'));
    const wechatBtn = inspectToolbarBtn(document.querySelector('[d-c="62011"], .btn-weixin'));
    return {
      messages,
      job_id: idMatch?.[1] || "",
      security_id: secMatch?.[1] ? decodeURIComponent(secMatch[1]) : "",
      job_title: jobTitle,
      salary,
      city,
      boss_name: bossName,
      job_url: href.startsWith("http") ? href : href ? "https://www.zhipin.com" + href : "",
      can_send_resume: resumeBtn.found ? resumeBtn.enabled : undefined,
      resume_disabled_reason: resumeBtn.found && !resumeBtn.enabled ? resumeBtn.reason : "",
      can_exchange_wechat: wechatBtn.found ? wechatBtn.enabled : undefined,
      wechat_disabled_reason: wechatBtn.found && !wechatBtn.enabled ? wechatBtn.reason : "",
    };
  });
};

const readBossToast = async (page) => {
  return page.evaluate(() => {
    const selectors = [".toast", ".boss-toast", ".el-message", ".message-toast", ".tip-text", ".dialog-wrap .tip", "[class*='toast']"];
    const texts = [];
    for (const sel of selectors) {
      for (const el of Array.from(document.querySelectorAll(sel))) {
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) continue;
        const t = (el.textContent || "").replace(/\\s+/g, " ").trim();
        if (t && t.length >= 2 && t.length <= 120) texts.push(t);
      }
    }
    return texts[0] || "";
  }).catch(() => "");
};
`;

async function runBossEgoChatInboxRule(
  rule: BossRule,
  store: RadarStore,
  hooks?: { onCircuitTripped?: (reason: string, recoveryAction?: string) => Promise<void> },
): Promise<RuleRunResult> {
  const startedAt = new Date().toISOString();
  const result: RuleRunResult = {
    provider: "boss_ego_lite",
    rule_id: rule.id,
    started_at: startedAt,
    finished_at: startedAt,
    fetched: 0,
    ingested: 0,
    deduped: 0,
    cross_merged: 0,
    deadlettered: 0,
  };

  if (store.isCircuitOpen("boss_ego_lite")) {
    const circuit = store.getProviderState().circuits["boss_ego_lite"];
    result.circuit_tripped = true;
    result.error = `Circuit breaker OPEN: ${circuit?.reason ?? "auth/risk halt"}.`;
    result.finished_at = new Date().toISOString();
    store.recordRuleRun(result);
    return result;
  }

  const cfg = getBossEgoConfig(store);
  const binary = resolveEgoBin(cfg);
  const health = await checkBossEgoLiteHealth(cfg);
  if (!health.available) {
    result.error = `ego-browser 未就绪（${binary}）: ${health.error ?? "not found"}`;
    result.finished_at = new Date().toISOString();
    store.recordRuleRun(result);
    return result;
  }

  const chatFilter = rule.chat_filter;
  const maxItems = Math.max(1, Math.min(25, rule.max_items || 15));
  const maxHistorySync = chatFilter?.sync_history ? Math.min(maxItems, chatFilter.max_history_sync ?? 10) : 0;
  const [jitterMin, jitterMax] = cfg.global_limits.jitter_sec;

  try {
    const script = `
${egoPreludeJs({ maxItems, maxHistorySync }, Math.max(1200, jitterMin * 250), Math.max(2500, jitterMax * 250))}
${EXTRACT_CHAT_DETAIL_FN}
let task;
let handedOff = false;
try {
  task = await openSpace();
  const page = await ensurePage(task);
  await page.goto("https://www.zhipin.com/web/geek/chat", { timeout: 45000 });
  await humanPause(page, 2200, 3600);
  const guard = await inspectPageGuard(page);
  if (guard.blocked) {
    handedOff = true;
    await task.handOff();
    emit({ ok: false, risk: guard, items: [] });
    return;
  }
  await page.waitForSelector(".friend-content", { timeout: 15000 }).catch(() => {});
  await gentleScroll(page, 2, "browse chat inbox list");
  const rows = await page.evaluate((limit) => {
    const nodes = Array.from(document.querySelectorAll(".friend-content"));
    const out = [];
    for (let idx = 0; idx < Math.min(nodes.length, limit); idx++) {
      const el = nodes[idx];
      const name = (el.querySelector(".name-text, .geek-name, .name")?.textContent || "").trim();
      const nameSpans = Array.from(el.querySelectorAll(".name-box > span")).map((s) => (s.textContent || "").trim()).filter(Boolean);
      const company = (el.querySelector(".company-name, .source-job")?.textContent || nameSpans[1] || "").trim();
      const bossTitle = (nameSpans[2] || "").trim();
      const titleLine = (el.querySelector(".job-name, .position-name")?.textContent || "").trim();
      const lastMsg = (el.querySelector(".last-msg-text, .last-msg, .gray")?.textContent || "").trim();
      const lastTime = (el.querySelector(".time, .last-time")?.textContent || "").trim();
      const unreadText = (el.querySelector(".notice-badge, .badge")?.textContent || "").trim();
      const unread = parseInt(unreadText, 10) || (el.querySelector(".notice-badge, .badge") ? 1 : 0);
      const li = el.closest("li");
      const uid = el.getAttribute("data-id") || li?.getAttribute("data-id") || li?.getAttribute("data-uid") || "";
      if (!name && !lastMsg) continue;
      out.push({
        idx,
        uid,
        security_id: "",
        job_id: "",
        name,
        boss_title: bossTitle,
        company: company || name,
        job_title: titleLine || "Boss 消息沟通",
        salary: "",
        city: "",
        unread,
        last_msg: lastMsg,
        last_time: lastTime,
        last_from_boss: unread > 0 || (lastMsg && !lastMsg.startsWith("[已读]") && !lastMsg.startsWith("[送达]")),
        initiated_by: unread > 0 ? "对方主动" : "",
        messages: [],
        job_desc: "",
      });
    }
    return out;
  }, INPUT.maxItems);

  const synced = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (i < INPUT.maxHistorySync && (row.unread > 0 || row.last_from_boss)) {
      await humanPause(page, 1200, 2200);
      try {
        await page.click(".friend-content >> nth=" + row.idx, { label: "open chat thread for sync" });
        await page.waitForSelector(".chat-message .message-item, .chat-position-content", { timeout: 8000 }).catch(() => {});
        await humanPause(page, 1200, 2000);
        const detail = await extractChatDetail(page);
        row.messages = detail.messages;
        if (detail.job_id) row.job_id = detail.job_id;
        if (detail.security_id) row.security_id = detail.security_id;
        if (detail.job_title) row.job_title = detail.job_title;
        if (detail.salary) row.salary = detail.salary;
        if (detail.city) row.city = detail.city;
        if (detail.job_url) row.job_url = detail.job_url;
        if (typeof detail.can_send_resume === "boolean") row.can_send_resume = detail.can_send_resume;
        if (typeof detail.can_exchange_wechat === "boolean") row.can_exchange_wechat = detail.can_exchange_wechat;
        if (detail.resume_disabled_reason) row.resume_disabled_reason = detail.resume_disabled_reason;
        if (detail.wechat_disabled_reason) row.wechat_disabled_reason = detail.wechat_disabled_reason;
      } catch {
        // Keep list summary even if clicking one thread fails.
      }
    }
    synced.push(row);
  }
  emit({ ok: true, items: synced });
} catch (err) {
  emit({ ok: false, items: [], error: err instanceof Error ? err.message : String(err) });
} finally {
  if (task && !handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
`;

    const chatRes = await runEgoBrowserScript<EgoChatScriptResult>(script, {
      binary,
      timeoutMs: Math.max(120_000, maxHistorySync * 18_000 + 60_000),
      quitAfter: cfg.global_limits.quit_app_after_task,
    });

    if (chatRes.risk?.blocked) {
      result.circuit_tripped = true;
      result.error = await tripBossCircuit(store, chatRes.risk, hooks);
      result.finished_at = new Date().toISOString();
      store.recordRuleRun(result);
      return result;
    }

    if (!chatRes.ok) {
      result.error = chatRes.error ?? "Ego Lite chat scan failed";
      result.finished_at = new Date().toISOString();
      store.recordRuleRun(result);
      return result;
    }

    for (const row of chatRes.items ?? []) {
      const included = shouldIncludeBossChatItem(
        {
          uid: row.uid,
          unread: row.unread,
          last_msg: row.last_msg,
          initiated_by: row.initiated_by,
          last_from_boss: row.last_from_boss,
        },
        chatFilter,
      );
      if (!included) continue;
      result.fetched += 1;

      const sourceJobId = row.job_id || `chat:${row.uid || shortHash(`${row.company}:${row.name}`, 10)}`;
      const lead: RawLeadInput = {
        provider: "boss_ego_lite",
        rule_id: rule.id,
        track: rule.track,
        priority: rule.priority,
        source_job_id: sourceJobId,
        company: row.company || row.name || "Boss 招聘方",
        title: row.job_title || "Boss 消息沟通",
        city: row.city || "unspecified",
        salary: row.salary || undefined,
        url: buildBossDetailUrl(row.job_id, row.security_id),
        description: [
          `Source: Boss Chat Inbox (Ego Lite)`,
          row.name ? `Recruiter: ${row.name}${row.boss_title ? ` (${row.boss_title})` : ""}` : "",
          row.last_time ? `Last Active: ${row.last_time}` : "",
          row.last_msg ? `Latest Message: ${row.last_msg}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
        tags: ["source:boss_ego_lite", "source:boss_chat_inbox"],
        boss_meta: {
          source_kind: "chat_inbox",
          job_id: row.job_id || undefined,
          security_id: row.security_id || undefined,
          friend_uid: row.uid || undefined,
          boss_name: row.name || undefined,
          boss_title: row.boss_title || undefined,
          unread_count: row.unread,
          awaiting_reply: row.unread > 0 || row.last_from_boss,
          last_msg: row.last_msg || undefined,
          last_time: row.last_time || undefined,
          can_send_resume: (row as unknown as { can_send_resume?: boolean }).can_send_resume,
          can_exchange_wechat: (row as unknown as { can_exchange_wechat?: boolean }).can_exchange_wechat,
          resume_disabled_reason: (row as unknown as { resume_disabled_reason?: string }).resume_disabled_reason || undefined,
          wechat_disabled_reason: (row as unknown as { wechat_disabled_reason?: string }).wechat_disabled_reason || undefined,
        },
      };

      const ingest = store.ingestLead(lead);
      if (ingest.action === "ingested") result.ingested += 1;
      else if (ingest.action === "cross_merged") result.cross_merged += 1;
      else result.deduped += 1;

      if (ingest.opportunity && row.messages?.length) {
        const existing = new Set(ingest.opportunity.sections.conversation.map((m) => `${m.role}:${m.content}`));
        for (const m of row.messages) {
          if (!m.text || existing.has(`${m.role}:${m.text}`)) continue;
          store.appendConversationMessage(ingest.opportunity.frontmatter.id, {
            role: m.role,
            channel: "boss",
            content: m.text,
          });
        }
      }
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }

  result.finished_at = new Date().toISOString();
  store.recordRuleRun(result);
  store.emitActivity({
    type: "ingest",
    provider: "boss_ego_lite",
    rule_id: rule.id,
    message: `Ego Lite [${rule.id} / chat_inbox]: matched ${result.fetched}, ingested ${result.ingested}, updated/deduped ${result.deduped}${result.error ? ` (${result.error})` : ""}`,
  });
  return result;
}

export async function performBossAction(
  store: RadarStore,
  opportunityId: string,
  action: BossInteractiveAction,
  message?: string,
  opts?: { skipOptimisticAppend?: boolean },
): Promise<{ ok: boolean; message: string; verified?: boolean }> {
  const rec = store.get(opportunityId);
  if (!rec) throw new Error(`Opportunity not found: ${opportunityId}`);

  if (store.isCircuitOpen("boss_ego_lite")) {
    const circuit = store.getProviderState().circuits["boss_ego_lite"];
    throw new Error(circuit?.reason ?? "Ego Lite 熔断器已开启，请先在 BOSS 官方页面确认后重置熔断");
  }

  const cfg = getBossEgoConfig(store);
  const binary = resolveEgoBin(cfg);
  const health = await checkBossEgoLiteHealth(cfg);
  if (!health.available) {
    throw new Error(`ego-browser 未就绪（${binary}）: ${health.error ?? "not found"}`);
  }

  const fm = rec.frontmatter;
  const meta = { ...(fm.boss_meta ?? {}) };
  const detailUrl = buildBossDetailUrl(meta.job_id || fm.source_job_id, meta.security_id, fm.url);

  if (action === "send_message" && !message?.trim()) {
    throw new Error("发送消息内容不能为空");
  }
  if (action === "send_image" && !message?.trim()) {
    throw new Error("缺少图片文件路径");
  }

  const script = `
${egoPreludeJs(
  {
    action,
    detailUrl,
    message: message?.trim() || "",
    imagePath: action === "send_image" ? message?.trim() || "" : "",
    bossName: meta.boss_name || "",
    company: fm.company,
    jobTitle: fm.title,
  },
  1000,
  2200,
)}
${EXTRACT_CHAT_DETAIL_FN}

const openMatchingChat = async (page) => {
  // 1. Try existing chat inbox first (works for all chat_inbox & already-greeted threads)
  await page.goto("https://www.zhipin.com/web/geek/chat", { timeout: 45000 });
  await humanPause(page, 1800, 3000);
  const guard = await inspectPageGuard(page);
  if (guard.blocked) return { ok: false, risk: guard };

  await page.waitForSelector(".friend-content", { timeout: 12000 }).catch(() => {});

  const findRowIdx = async () => page.evaluate(({ bossName, company, jobTitle }) => {
    const cleanCompany = (company || "").replace(/\\s*\\(BOSS直聘.*\\)/g, "").trim();
    const nodes = Array.from(document.querySelectorAll(".friend-content"));
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < nodes.length; i++) {
      const txt = (nodes[i].textContent || "").replace(/\\s+/g, " ");
      let score = 0;
      if (bossName && txt.includes(bossName)) score += 5;
      if (cleanCompany && cleanCompany.length >= 2 && txt.includes(cleanCompany)) score += 4;
      if (jobTitle && jobTitle.length >= 3 && txt.includes(jobTitle.slice(0, 8))) score += 2;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    return bestScore >= 4 ? bestIdx : -1;
  }, { bossName: INPUT.bossName, company: INPUT.company, jobTitle: INPUT.jobTitle });

  let idx = await findRowIdx();
  if (idx < 0) {
    // Scroll chat list slightly to find older threads
    await gentleScroll(page, 3, "scroll Boss chat list to locate thread");
    idx = await findRowIdx();
  }

  if (idx >= 0) {
    await page.click(".friend-content >> nth=" + idx, { label: "open matching recruiter chat" });
    await page.waitForSelector("#chat-input, .chat-message .message-item", { timeout: 10000 }).catch(() => {});
    await humanPause(page, 1200, 2000);
    return { ok: true, via: "chat_inbox" };
  }

  // 2. Fallback to job detail page ("立即沟通 / 继续沟通") when not yet in chat inbox
  if (INPUT.detailUrl) {
    await page.goto(INPUT.detailUrl, { timeout: 45000 });
    await humanPause(page, 1800, 3000);
    const guardDetail = await inspectPageGuard(page);
    if (guardDetail.blocked) return { ok: false, risk: guardDetail };
    await gentleScroll(page, 1, "read job header before chatting");
    const hasChatBtn = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll("a, button")).find((el) =>
        /立即沟通|继续沟通/.test((el.textContent || "").trim()),
      );
      if (!btn) return false;
      btn.setAttribute("data-radar-chat-btn", "1");
      return true;
    });
    if (!hasChatBtn) {
      return { ok: false, error: "未在消息列表找到该招聘者，且职位页未找到「立即沟通 / 继续沟通」按钮" };
    }
    await page.click('[data-radar-chat-btn="1"]', { label: "click start chat on job page" });
    await humanPause(page, 2200, 3600);
    const guardAfter = await inspectPageGuard(page);
    if (guardAfter.blocked) return { ok: false, risk: guardAfter };
    await page.waitForSelector("#chat-input, .chat-message .message-item", { timeout: 12000 }).catch(() => {});
    return { ok: true, via: "job_detail" };
  }

  return { ok: false, error: "未在 Boss 消息列表中找到对应招聘者会话（且缺少岗位链接）" };
};

let task;
let handedOff = false;
try {
  task = await openSpace();
  const page = await ensurePage(task);

  const opened = await openMatchingChat(page);
  if (opened.risk?.blocked) {
    handedOff = true;
    await task.handOff();
    emit({ ok: false, risk: opened.risk });
    return;
  }
  if (!opened.ok) {
    emit({ ok: false, error: opened.error });
    return;
  }

  // Action: greet or send_message -> real typing + real send button + DOM verification
  if (INPUT.action === "greet" || INPUT.action === "send_message") {
    if (INPUT.message) {
      const preSelfCount = await page.evaluate(() => document.querySelectorAll(".chat-message li.item-myself").length);
      const editorReady = await page.waitForSelector("#chat-input", { timeout: 10000 }).catch(() => null);
      if (!editorReady) {
        emit({ ok: false, error: "已打开会话，但未定位到 BOSS 聊天输入框 (#chat-input)" });
        return;
      }
      await page.click("#chat-input", { label: "focus Boss chat input box" });
      await humanPause(page, 350, 750);
      await humanType(page, INPUT.message);
      await humanPause(page, 500, 1000);

      const canClickSend = await page.evaluate(() => {
        const btn = document.querySelector('button[d-c="62013"], button.btn-send');
        return Boolean(btn && !btn.classList.contains("disabled") && !btn.hasAttribute("disabled"));
      });
      if (canClickSend) {
        await page.click('button[d-c="62013"], button.btn-send', { label: "click Boss send message button" });
      } else {
        await page.keyboard.press("Enter");
      }
      await humanPause(page, 1600, 2400);

      const toast = await readBossToast(page);
      const verify = await page.evaluate(({ prev, snippet }) => {
        const selfMsgs = Array.from(document.querySelectorAll(".chat-message li.item-myself"));
        const lastText = (selfMsgs[selfMsgs.length - 1]?.innerText || "").trim();
        return {
          countIncreased: selfMsgs.length > prev,
          matchedSnippet: Boolean(snippet && lastText.includes(snippet.slice(0, 12))),
        };
      }, { prev: preSelfCount, snippet: INPUT.message });

      if (!verify.countIncreased && !verify.matchedSnippet) {
        emit({
          ok: false,
          error: toast ? ("BOSS 提示未发送成功: " + toast) : "已输入消息但未在 BOSS 对话流中确认发送成功，请在 Ego Lite 检查",
        });
        return;
      }
    }
    const detail = await extractChatDetail(page);
    emit({ ok: true, verified: true, via: opened.via, messages: detail.messages, detail });
    return;
  }

  // Action: send_image -> real file input upload (.btn-sendimg input[type="file"]) + DOM self-check
  if (INPUT.action === "send_image") {
    const pre = await page.evaluate(() => ({
      selfCount: document.querySelectorAll(".chat-message li.item-myself").length,
      imgCount: document.querySelectorAll(".chat-message li.item-myself img").length,
    }));
    const inputCheck = await page.evaluate(() => {
      const el =
        document.querySelector('.btn-sendimg input[type="file"]') ||
        document.querySelector('.chat-controls input[type="file"][accept*="image"]');
      if (!el) return { found: false };
      const parent = el.closest(".btn-sendimg, .toolbar-btn");
      const cls = String(parent?.className || "");
      const disabled = cls.includes("unable") || cls.includes("disabled") || el.hasAttribute("disabled");
      const tip = parent?.getAttribute("aria-label") || parent?.getAttribute("title") || "";
      el.setAttribute("data-radar-img-input", "1");
      return { found: true, disabled, tip };
    });
    if (!inputCheck.found) {
      emit({ ok: false, error: "未在聊天工具栏找到图片上传入口" });
      return;
    }
    if (inputCheck.disabled) {
      emit({ ok: false, error: "当前会话暂不允许发图片" + (inputCheck.tip ? "（" + inputCheck.tip + "）" : "") });
      return;
    }

    await page.setInputFiles('[data-radar-img-input="1"]', [INPUT.imagePath]);
    await humanPause(page, 2200, 3400);

    // If BOSS opens an image preview/confirm dialog, click confirm automatically
    const confirmImg = await page.evaluate(() => {
      const isVisible = (el) => {
        if (!el) return false;
        const st = window.getComputedStyle(el);
        return st.display !== "none" && st.visibility !== "hidden" && el.getBoundingClientRect().width > 0;
      };
      const boxes = Array.from(document.querySelectorAll(".dialog-container, .boss-dialog, .sentence-popover")).filter(isVisible);
      for (const box of boxes) {
        const btn = Array.from(box.querySelectorAll(".btn-sure-v2, .btn-confirm, button, span")).find((el) =>
          isVisible(el) && /^(确定|发送|确认发送)$/.test((el.textContent || "").trim()),
        );
        if (btn) {
          btn.setAttribute("data-radar-img-confirm", "1");
          return true;
        }
      }
      return false;
    });
    if (confirmImg) {
      await page.click('[data-radar-img-confirm="1"]', { label: "confirm image upload in dialog" });
      await humanPause(page, 1800, 2600);
    }

    const toast = await readBossToast(page);
    const post = await page.evaluate(() => ({
      selfCount: document.querySelectorAll(".chat-message li.item-myself").length,
      imgCount: document.querySelectorAll(".chat-message li.item-myself img").length,
    }));
    const verified = post.imgCount > pre.imgCount || post.selfCount > pre.selfCount;
    if (!verified) {
      emit({
        ok: false,
        error: toast ? ("对方平台提示未发送成功：" + toast) : "图片上传后未在聊天流中检测到新图片消息，可能是对方尚未回复或格式受限",
      });
      return;
    }

    const detail = await extractChatDetail(page);
    emit({ ok: true, verified: true, toast, messages: detail.messages, detail });
    return;
  }

  // Action: send_resume -> real <div d-c="62009"> click + secondary confirmation popover/dialog + verification
  if (INPUT.action === "send_resume") {
    const preCount = await page.evaluate(() => document.querySelectorAll(".chat-message li.message-item").length);
    const btnCheck = await page.evaluate(() => {
      const el =
        document.querySelector('[d-c="62009"]') ||
        Array.from(document.querySelectorAll(".chat-controls .toolbar-btn, .chat-controls div, .chat-controls button, .chat-controls span")).find(
          (n) => /^发简历$|^发送简历$/.test((n.textContent || "").trim()),
        );
      if (!el) return { found: false };
      const cls = String(el.className || "");
      const disabled = cls.includes("unable") || cls.includes("disabled") || el.hasAttribute("disabled");
      const tip = el.getAttribute("aria-label") || el.getAttribute("title") || "";
      el.setAttribute("data-radar-resume-btn", "1");
      return { found: true, disabled, tip };
    });
    if (!btnCheck.found) {
      emit({ ok: false, error: "未在 BOSS 聊天工具栏找到「发简历」按钮（[d-c=62009]）" });
      return;
    }
    if (btnCheck.disabled) {
      emit({ ok: false, error: "BOSS 当前不允许发简历" + (btnCheck.tip ? "（" + btnCheck.tip + "）" : "（通常需先和对方互发消息或已发过简历）") });
      return;
    }

    await page.click('[data-radar-resume-btn="1"]', { label: "click Boss send resume toolbar button" });
    await humanPause(page, 1200, 2000);

    // Inspect secondary confirmation popover / attached resume selector
    const popupState = await page.evaluate(() => {
      const isVisible = (el) => {
        if (!el) return false;
        const st = window.getComputedStyle(el);
        return st.display !== "none" && st.visibility !== "hidden" && el.getBoundingClientRect().width > 0;
      };
      // If BOSS asks to upload a resume first because none exists
      const uploadDialog = document.querySelector(".upload-resume-dialog .dialog-container");
      if (isVisible(uploadDialog)) {
        return { kind: "upload_required" };
      }
      // Look for visible resume list items inside popover/dialog and mark first one if needed
      const containers = Array.from(document.querySelectorAll(".sentence-popover, .panel-resume, .resume-panel, .dialog-container, .popover-content, .boss-dialog")).filter(isVisible);
      for (const box of containers) {
        const resumeItems = Array.from(box.querySelectorAll("li, .resume-item, [class*='resume-item']")).filter(isVisible);
        if (resumeItems.length > 0 && !box.querySelector(".active, .selected, input:checked")) {
          resumeItems[0].setAttribute("data-radar-resume-item", "1");
        }
        const confirmBtn = Array.from(box.querySelectorAll(".btn-sure-v2, .btn-confirm, button, span, a, div")).find((el) => {
          if (!isVisible(el)) return false;
          const t = (el.textContent || "").trim();
          return /^(确定|确认|发送|立即发送|发送简历|发送附件简历)$/.test(t);
        });
        if (confirmBtn) {
          confirmBtn.setAttribute("data-radar-resume-confirm", "1");
          return { kind: "confirm_found", confirmText: (confirmBtn.textContent || "").trim(), hasItemToSelect: Boolean(box.querySelector('[data-radar-resume-item="1"]')) };
        }
      }
      return { kind: "no_popup" };
    });

    if (popupState.kind === "upload_required") {
      emit({ ok: false, error: "你的 BOSS 直聘账号尚未上传附件简历，BOSS 弹出了上传简历窗口，请先在 BOSS 网页上传一份 PDF 简历。" });
      return;
    }

    if (popupState.kind === "confirm_found") {
      if (popupState.hasItemToSelect) {
        await page.click('[data-radar-resume-item="1"]', { label: "select attached resume in Boss popover" }).catch(() => {});
        await humanPause(page, 400, 800);
      }
      await page.click('[data-radar-resume-confirm="1"]', { label: "confirm send resume in Boss dialog" });
      await humanPause(page, 1600, 2400);
    }

    const toast = await readBossToast(page);
    const postCount = await page.evaluate(() => document.querySelectorAll(".chat-message li.message-item").length);
    const verified = postCount > preCount || /已发送|发送成功|已投递/.test(toast);

    if (!verified && toast) {
      emit({ ok: false, error: "BOSS 返回提示：" + toast });
      return;
    }
    if (!verified && popupState.kind === "no_popup") {
      emit({ ok: false, error: "已点击「发简历」但未检测到二次确认弹窗或新简历消息，请在 Ego Lite 检查该会话是否允许发简历。" });
      return;
    }

    const detail = await extractChatDetail(page);
    emit({ ok: true, verified, toast, messages: detail.messages, detail });
    return;
  }

  // Action: exchange_wechat -> real <div d-c="62011"> click + "确认与对方交换微信吗？" 确定 button + verification
  if (INPUT.action === "exchange_wechat") {
    const preCount = await page.evaluate(() => document.querySelectorAll(".chat-message li.message-item").length);
    const btnCheck = await page.evaluate(() => {
      const el =
        document.querySelector('[d-c="62011"], .btn-weixin') ||
        Array.from(document.querySelectorAll(".chat-controls .toolbar-btn, .chat-controls div, .chat-controls button, .chat-controls span")).find(
          (n) => /^换微信$|^交换微信$/.test((n.textContent || "").trim()),
        );
      if (!el) return { found: false };
      const cls = String(el.className || "");
      const disabled = cls.includes("unable") || cls.includes("disabled") || el.hasAttribute("disabled");
      const tip = el.getAttribute("aria-label") || el.getAttribute("title") || "";
      el.setAttribute("data-radar-wechat-btn", "1");
      return { found: true, disabled, tip };
    });
    if (!btnCheck.found) {
      emit({ ok: false, error: "未在 BOSS 聊天工具栏找到「换微信」按钮（[d-c=62011]）" });
      return;
    }
    if (btnCheck.disabled) {
      emit({ ok: false, error: "BOSS 当前不可交换微信" + (btnCheck.tip ? "（" + btnCheck.tip + "）" : "（通常需双方互发消息后才解锁，或已发起过请求）") });
      return;
    }

    await page.click('[data-radar-wechat-btn="1"]', { label: "click Boss exchange WeChat toolbar button" });
    await humanPause(page, 1000, 1800);

    const confirmFound = await page.evaluate(() => {
      const isVisible = (el) => {
        if (!el) return false;
        const st = window.getComputedStyle(el);
        return st.display !== "none" && st.visibility !== "hidden" && el.getBoundingClientRect().width > 0;
      };
      const boxes = Array.from(document.querySelectorAll(".sentence-popover, .panel-contact, .dialog-container, .boss-dialog, .popover-content")).filter(isVisible);
      for (const box of boxes) {
        const txt = (box.textContent || "").replace(/\\s+/g, " ");
        if (/电话/.test(txt) && !/微信/.test(txt)) continue; // never accidentally confirm phone dialog
        const btn = Array.from(box.querySelectorAll(".btn-sure-v2, .btn-confirm, button, span, a")).find((el) => {
          if (!isVisible(el)) return false;
          return /^(确定|确认|发送|同意)$/.test((el.textContent || "").trim());
        });
        if (btn) {
          btn.setAttribute("data-radar-wechat-confirm", "1");
          return { found: true, boxText: txt.slice(0, 80) };
        }
      }
      return { found: false };
    });

    if (confirmFound.found) {
      await page.click('[data-radar-wechat-confirm="1"]', { label: "confirm Boss exchange WeChat dialog" });
      await humanPause(page, 1600, 2400);
    }

    const toast = await readBossToast(page);
    const postCount = await page.evaluate(() => document.querySelectorAll(".chat-message li.message-item").length);
    const verified = postCount > preCount || /已发送|请求已发|等待对方/.test(toast);

    if (!verified && toast) {
      emit({ ok: false, error: "BOSS 返回提示：" + toast });
      return;
    }
    if (!verified && !confirmFound.found) {
      emit({ ok: false, error: "已点击「换微信」但未弹出确认框或产生新消息，可能是对方尚未回复或未绑定微信号，请在 Ego Lite 检查。" });
      return;
    }

    const detail = await extractChatDetail(page);
    emit({ ok: true, verified, toast, messages: detail.messages, detail });
    return;
  }

  // Action: sync_chat
  const detail = await extractChatDetail(page);
  emit({ ok: true, verified: true, messages: detail.messages, detail });
} catch (err) {
  emit({ ok: false, error: err instanceof Error ? err.message : String(err) });
} finally {
  if (task && !handedOff) {
    await task.finish({ keep: [] }).catch(() => {});
  }
}
`;

  const res = await runEgoBrowserScript<{
    ok: boolean;
    verified?: boolean;
    toast?: string;
    via?: string;
    risk?: { blocked: boolean; code: string; message: string };
    messages?: Array<{ role: "me" | "recruiter" | "system"; text: string; image_url?: string; time_label?: string }>;
    detail?: {
      job_title?: string;
      salary?: string;
      city?: string;
      boss_name?: string;
      job_id?: string;
      security_id?: string;
      can_send_resume?: boolean;
      can_exchange_wechat?: boolean;
      resume_disabled_reason?: string;
      wechat_disabled_reason?: string;
    };
    error?: string;
  }>(script, {
    binary,
    timeoutMs: 120_000,
    quitAfter: false, // keep Ego Lite responsive during interactive sessions
  });

  if (res.risk?.blocked) {
    const errMsg = await tripBossCircuit(store, res.risk);
    throw new Error(errMsg);
  }
  if (!res.ok) {
    throw new Error(res.error ?? `Boss Ego Lite 操作失败: ${action}`);
  }

  // Sync any newly fetched metadata & conversation messages back into the local Markdown record
  if (res.detail) {
    if (res.detail.boss_name && !meta.boss_name) meta.boss_name = res.detail.boss_name;
    if (res.detail.job_id && !meta.job_id) meta.job_id = res.detail.job_id;
    if (res.detail.security_id && !meta.security_id) meta.security_id = res.detail.security_id;
    if (res.detail.salary && !fm.salary) fm.salary = res.detail.salary;
    if (res.detail.city && (!fm.city || fm.city === "unspecified")) fm.city = res.detail.city;
    if (typeof res.detail.can_send_resume === "boolean") {
      meta.can_send_resume = res.detail.can_send_resume;
      meta.resume_disabled_reason = res.detail.can_send_resume ? undefined : (res.detail.resume_disabled_reason || "双方回复后可用");
    }
    if (typeof res.detail.can_exchange_wechat === "boolean") {
      meta.can_exchange_wechat = res.detail.can_exchange_wechat;
      meta.wechat_disabled_reason = res.detail.can_exchange_wechat ? undefined : (res.detail.wechat_disabled_reason || "双方回复后可用");
    }
  }

  const syncMessagesFromResult = (): number => {
    const fresh = store.get(opportunityId);
    if (!fresh || !res.messages?.length) return 0;
    const existingKeys = new Set(
      fresh.sections.conversation.map((m) => `${m.role}:${m.content}:${m.image_url || ""}`),
    );
    const existingPlain = new Set(fresh.sections.conversation.map((m) => `${m.role}:${m.content}`));
    let added = 0;
    for (const m of res.messages) {
      const key = `${m.role}:${m.text}:${m.image_url || ""}`;
      if (!m.text || existingKeys.has(key)) continue;
      // Avoid duplicating an optimistic local "[图片]" sent by "me" when Boss returns the CDN image URL
      if (m.role === "me" && m.text === "[图片]" && existingPlain.has("me:[图片]")) continue;
      if (!m.image_url && existingPlain.has(`${m.role}:${m.text}`)) continue;
      store.appendConversationMessage(opportunityId, {
        role: m.role,
        channel: "boss",
        content: m.text,
        ...(m.image_url ? { image_url: m.image_url } : {}),
      });
      existingKeys.add(key);
      existingPlain.add(`${m.role}:${m.text}`);
      added += 1;
    }
    return added;
  };

  if (action === "greet" || action === "send_message") {
    meta.greeted = true;
    fm.boss_meta = meta;
    store.saveRecord(rec);
    const added = syncMessagesFromResult();
    if (!opts?.skipOptimisticAppend) {
      if (message?.trim() && added === 0) {
        store.appendConversationMessage(opportunityId, {
          role: "me",
          channel: "boss",
          content: message.trim(),
          delivery: res.verified ? "delivered" : "pending",
        });
      } else if (!message?.trim() && action === "greet") {
        store.appendConversationMessage(opportunityId, {
          role: "me",
          channel: "boss",
          content: "【Boss打招呼】发起沟通",
          delivery: res.verified ? "delivered" : "pending",
        });
      }
    }
    return {
      ok: true,
      verified: Boolean(res.verified),
      message: message?.trim() ? "已送达" : "已发起沟通",
    };
  }

  if (action === "send_image") {
    meta.greeted = true;
    fm.boss_meta = meta;
    store.saveRecord(rec);
    syncMessagesFromResult();
    return {
      ok: true,
      verified: Boolean(res.verified),
      message: "已送达",
    };
  }

  if (action === "send_resume") {
    meta.applied = true;
    fm.boss_meta = meta;
    store.saveRecord(rec);
    const added = syncMessagesFromResult();
    if (!opts?.skipOptimisticAppend && added === 0) {
      store.appendConversationMessage(opportunityId, {
        role: "me",
        channel: "boss",
        content: "【简历卡片】已发送我的附件资料",
        delivery: res.verified ? "delivered" : "pending",
      });
    }
    return {
      ok: true,
      verified: Boolean(res.verified),
      message: "已送达",
    };
  }

  if (action === "exchange_wechat") {
    meta.wechat_requested = true;
    fm.boss_meta = meta;
    store.saveRecord(rec);
    const added = syncMessagesFromResult();
    if (!opts?.skipOptimisticAppend && added === 0) {
      store.appendConversationMessage(opportunityId, {
        role: "me",
        channel: "boss",
        content: "【微信交换】已发起交换微信请求，等待对方同意",
        delivery: res.verified ? "delivered" : "pending",
      });
    }
    return {
      ok: true,
      verified: Boolean(res.verified),
      message: "已送达",
    };
  }

  fm.boss_meta = meta;
  store.saveRecord(rec);
  const added = syncMessagesFromResult();
  return {
    ok: true,
    verified: true,
    message: `已通过 Ego Lite 同步 BOSS 实时聊天记录（新增 ${added} 条）`,
  };
}

export async function enrichBossCardDetail(
  store: RadarStore,
  opportunityId: string,
  opts?: { bypassDailyCap?: boolean },
): Promise<{ ok: boolean; updated: boolean; message: string; description_length?: number }> {
  const rec = store.get(opportunityId);
  if (!rec) throw new Error(`Opportunity not found: ${opportunityId}`);
  if (store.isCircuitOpen("boss_ego_lite")) {
    const circuit = store.getProviderState().circuits["boss_ego_lite"];
    return {
      ok: false,
      updated: false,
      message: `Boss (Ego Lite) 熔断保护开启中：${circuit?.reason ?? "auth/risk halt"}`,
    };
  }

  const fm = rec.frontmatter;
  const meta = fm.boss_meta ?? {};
  const url = buildBossDetailUrl(meta.job_id || fm.source_job_id, meta.security_id, fm.url);
  if (!url) {
    return { ok: false, updated: false, message: "缺少 Boss 岗位链接，无法在 Ego Lite 中打开详情页" };
  }

  const cfg = getBossEgoConfig(store);
  if (!opts?.bypassDailyCap && store.getDailyCount("boss_detail") >= cfg.global_limits.max_details_per_day) {
    return {
      ok: false,
      updated: false,
      message: `已达每日 Boss 详情浏览上限 (${cfg.global_limits.max_details_per_day})`,
    };
  }

  const res = await fetchBossDetailsViaEgo(
    store,
    [{ id: opportunityId, url }],
    { maxPerBatch: 1, bypassDailyCap: opts?.bypassDailyCap },
  );
  if (res.risk?.blocked) {
    const msg = await tripBossCircuit(store, res.risk);
    return { ok: false, updated: false, message: msg };
  }
  const item = res.items[0];
  if (!item?.ok || !item.full_jd) {
    return { ok: false, updated: false, message: item?.error ?? "未能从 Ego Lite 详情页读取完整 JD" };
  }
  const len = applyFullJdToRecord(store, opportunityId, item);
  return {
    ok: true,
    updated: true,
    message: `已通过 Ego Lite 补全完整 JD（${len} 字符）`,
    description_length: len,
  };
}
