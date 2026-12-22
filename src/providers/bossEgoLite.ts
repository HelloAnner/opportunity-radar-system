import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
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

const execFileAsync = promisify(execFile);

const RESULT_SENTINEL = "__RADAR_EGO_RESULT__:";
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

export type BossInteractiveAction = "greet" | "send_resume" | "exchange_wechat" | "sync_chat";

export interface BossRiskDetection {
  blocked: boolean;
  code?: "AUTH_REQUIRED" | "CAPTCHA_REQUIRED" | "SECURITY_CHECK" | "ENVIRONMENT_RISK";
  message?: string;
  recovery_action?: string;
}

export interface EgoBrowserRuntimeInfo {
  available: boolean;
  binary: string;
  version: string;
  error?: string;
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

// Single-flight mutex so scheduled scans and interactive UI actions never collide in Ego Lite.
let egoQueue: Promise<unknown> = Promise.resolve();
function withEgoLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = egoQueue.then(fn, fn);
  egoQueue = next.catch(() => {});
  return next;
}

function resolveEgoBin(cfg?: BossEgoConfig): string {
  return cfg?.ego_binary?.trim() || "ego-browser";
}

function withExtendedPath(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${process.env.HOME ?? ""}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ""}:/usr/sbin:/sbin`,
  };
}

export function isBossProviderId(provider?: string | null): boolean {
  return provider === "boss_ego_lite" || provider === "boss_agent_cli";
}

export function hasBossProvider(providers?: string[] | null): boolean {
  return Array.isArray(providers) && providers.some((p) => isBossProviderId(p));
}

export function buildBossSearchUrl(rule: Pick<BossRule, "query" | "city" | "url">): string {
  if (rule.url?.trim()) return rule.url.trim();
  const params = new URLSearchParams();
  if (rule.query?.trim()) params.set("query", rule.query.trim());
  const city = rule.city?.trim();
  if (city) {
    params.set("city", BOSS_CITY_CODES[city] ?? "100010000");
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
  const binary = resolveEgoBin(cfg);
  try {
    const out = await execFileAsync(binary, ["--version"], {
      timeout: 10_000,
      env: withExtendedPath(),
    });
    const version = (out.stdout || out.stderr || "OK").trim().split(/\r?\n/)[0] ?? "OK";
    return { available: true, binary, version };
  } catch (err) {
    return {
      available: false,
      binary,
      version: "Unavailable",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function quitEgoLiteAppIfRequested(quitApp: boolean): Promise<void> {
  if (!quitApp || process.platform !== "darwin") return;
  try {
    await execFileAsync("osascript", ["-e", 'tell application "ego lite" to quit'], {
      timeout: 8_000,
    });
  } catch {
    // App may already be closed; ignore cleanly.
  }
}

async function runEgoBrowserScript<T>(
  script: string,
  opts: { binary: string; timeoutMs?: number; quitAfter?: boolean },
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 180_000;
  return withEgoLock(async () => {
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = spawn(opts.binary, ["nodejs"], {
          env: withExtendedPath(),
          stdio: ["pipe", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        const timer = setTimeout(() => {
          child.kill("SIGTERM");
          reject(new Error(`ego-browser script timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);

        child.stdout.on("data", (chunk) => {
          out += chunk.toString();
        });
        child.stderr.on("data", (chunk) => {
          err += chunk.toString();
        });
        child.on("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (out.includes(RESULT_SENTINEL)) {
            resolve(out);
            return;
          }
          if (code !== 0) {
            reject(new Error(`ego-browser exited ${code}: ${(err || out).trim().slice(0, 400)}`));
            return;
          }
          reject(new Error(`ego-browser did not emit structured result: ${out.trim().slice(0, 300)}`));
        });

        child.stdin.write(script, "utf8");
        child.stdin.end();
      });

      const lines = stdout.split(/\r?\n/);
      const sentinelLine = [...lines].reverse().find((l) => l.startsWith(RESULT_SENTINEL));
      if (!sentinelLine) {
        throw new Error(`Missing ${RESULT_SENTINEL} output from ego-browser`);
      }
      return JSON.parse(sentinelLine.slice(RESULT_SENTINEL.length)) as T;
    } finally {
      if (opts.quitAfter) {
        await quitEgoLiteAppIfRequested(true);
      }
    }
  });
}

// Reusable in-script helpers for human-like pacing and non-evasive risk detection.
function egoPreludeJs(payload: Record<string, unknown>, minDelayMs: number, maxDelayMs: number): string {
  return `
const INPUT = ${JSON.stringify(payload)};
const SENTINEL = ${JSON.stringify(RESULT_SENTINEL)};
const SPACE_NAME = ${JSON.stringify(TASK_SPACE_NAME)};
const randInt = (lo, hi) => lo + Math.floor(Math.random() * (Math.max(lo, hi) - lo + 1));
const humanPause = async (page, lo = ${minDelayMs}, hi = ${maxDelayMs}) => {
  await page.waitForTimeout(randInt(lo, hi));
};
const gentleScroll = async (page, steps = 3, label = "browse list naturally") => {
  for (let i = 0; i < steps; i++) {
    try {
      await page.mouse.move(randInt(360, 780), randInt(280, 560), { label });
      await page.mouse.wheel(0, randInt(380, 720), { label });
    } catch {
      // ignore wheel hiccups on non-scrollable frames
    }
    await page.waitForTimeout(randInt(750, 1850));
  }
};
const humanType = async (page, text) => {
  for (const ch of text) {
    await page.keyboard.type(ch);
    await page.waitForTimeout(randInt(38, 105));
  }
};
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
const openSpace = async () => {
  const spaces = await listTaskSpaces();
  const existing = spaces.find((s) => s.name === SPACE_NAME);
  if (existing && existing.ownership === "user") {
    return claimTaskSpace(existing.id);
  }
  if (existing && existing.ownership === "agentDelegatedToUser") {
    return takeOverTaskSpace(existing.id);
  }
  return taskSpace(SPACE_NAME);
};
const emit = (obj) => console.log(SENTINEL + JSON.stringify(obj));
const ensurePage = async (task) => {
  const pages = await task.pages();
  if (pages.length > 0) return pages[0];
  const tabs = await task.tabs();
  if (tabs.length > 0) return task.adopt(tabs[0].page);
  return task.newPage();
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
      const company = (card.querySelector(".company-name a, .company-name")?.textContent || "").trim();
      const salary = (card.querySelector(".salary, .job-salary")?.textContent || "").trim();
      const city = (card.querySelector(".job-area, .job-area-wrapper")?.textContent || "").trim();
      const tags = Array.from(card.querySelectorAll(".tag-list li, .job-tag-list li")).map((el) => (el.textContent || "").trim()).filter(Boolean);
      const welfare = (card.querySelector(".info-desc")?.textContent || "").trim().split(/[，,、\\s]+/).filter(Boolean);
      const bossRaw = (card.querySelector(".info-public")?.textContent || "").trim();
      const bossName = (card.querySelector(".info-public em, .info-public .boss-name")?.textContent || bossRaw.split(/\\s+/)[0] || "").trim();
      const bossTitle = bossRaw.replace(bossName, "").trim();
      const activeText = (card.querySelector(".boss-online-tag, .boss-active-time")?.textContent || "").trim();
      const snippet = (card.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 600);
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
        maxPerBatch: Math.max(0, maxDetailsPerDay - store.getDailyCount("boss_detail")),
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
  await page.waitForSelector(".friend-content, .geek-list-inner, .user-list", { timeout: 15000 }).catch(() => {});
  await gentleScroll(page, 2, "browse chat inbox list");
  const rows = await page.evaluate((limit) => {
    const nodes = Array.from(document.querySelectorAll(".geek-item, .friend-content, .user-list li"));
    const out = [];
    for (let idx = 0; idx < Math.min(nodes.length, limit); idx++) {
      const el = nodes[idx];
      const name = (el.querySelector(".name-text, .geek-name, .name")?.textContent || "").trim();
      const company = (el.querySelector(".company-name, .source-job, .name-box span")?.textContent || "").trim();
      const titleLine = (el.querySelector(".job-name, .position-name")?.textContent || "").trim();
      const lastMsg = (el.querySelector(".last-msg, .last-msg-text, .gray")?.textContent || "").trim();
      const lastTime = (el.querySelector(".time, .last-time")?.textContent || "").trim();
      const unreadText = (el.querySelector(".notice-badge, .badge")?.textContent || "").trim();
      const unread = parseInt(unreadText, 10) || (el.querySelector(".notice-badge, .badge") ? 1 : 0);
      const uid = el.getAttribute("data-id") || el.getAttribute("data-uid") || el.closest("[data-id]")?.getAttribute("data-id") || "";
      if (!name && !lastMsg) continue;
      out.push({
        idx,
        uid,
        security_id: "",
        job_id: "",
        name,
        boss_title: "",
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
      await humanPause(page, 1400, 2800);
      try {
        await page.evaluate((targetIdx) => {
          const nodes = Array.from(document.querySelectorAll(".geek-item, .friend-content, .user-list li"));
          nodes[targetIdx]?.click();
        }, row.idx);
        await humanPause(page, 1600, 2600);
        const detail = await page.evaluate(() => {
          const msgNodes = Array.from(document.querySelectorAll(".message-item, .item-myself, .item-friend"));
          const messages = msgNodes.slice(-20).map((m) => {
            const cls = String(m.className || "");
            const isSelf = cls.includes("myself") || cls.includes("self");
            const text = (m.querySelector(".text, .message-text, .msg-text")?.textContent || m.textContent || "").trim();
            return text ? { role: isSelf ? "me" : "recruiter", text } : null;
          }).filter(Boolean);
          const posLink = document.querySelector("a[href*='/job_detail/']");
          const href = posLink?.getAttribute("href") || "";
          const idMatch = href.match(/job_detail\\/([^.?/]+)\\.html/);
          const secMatch = href.match(/[?&]securityId=([^&]+)/);
          const jobTitle = (document.querySelector(".position-content .position-name, .job-name")?.textContent || "").trim();
          const salary = (document.querySelector(".position-content .salary, .salary")?.textContent || "").trim();
          const city = (document.querySelector(".position-content .city, .job-area")?.textContent || "").trim();
          return {
            messages,
            job_id: idMatch?.[1] || "",
            security_id: secMatch?.[1] ? decodeURIComponent(secMatch[1]) : "",
            job_title: jobTitle,
            salary,
            city,
            job_url: href.startsWith("http") ? href : href ? "https://www.zhipin.com" + href : "",
          };
        });
        row.messages = detail.messages;
        if (detail.job_id) row.job_id = detail.job_id;
        if (detail.security_id) row.security_id = detail.security_id;
        if (detail.job_title) row.job_title = detail.job_title;
        if (detail.salary) row.salary = detail.salary;
        if (detail.city) row.city = detail.city;
        if (detail.job_url) row.job_url = detail.job_url;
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
          row.name ? `Recruiter: ${row.name}` : "",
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
          unread_count: row.unread,
          awaiting_reply: row.unread > 0 || row.last_from_boss,
          last_msg: row.last_msg || undefined,
          last_time: row.last_time || undefined,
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
): Promise<{ ok: boolean; message: string }> {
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

  if (action === "greet" || action === "send_resume") {
    if (!detailUrl) {
      throw new Error("缺少 Boss 岗位链接（url / job_id），无法在 Ego Lite 中打开对应职位页");
    }
  }

  const script = `
${egoPreludeJs(
  {
    action,
    detailUrl,
    message: message?.trim() || "",
    bossName: meta.boss_name || "",
    company: fm.company,
  },
  1200,
  2600,
)}
let task;
let handedOff = false;
try {
  task = await openSpace();
  const page = await ensurePage(task);

  if (INPUT.action === "greet" || INPUT.action === "send_resume") {
    await page.goto(INPUT.detailUrl, { timeout: 45000 });
    await humanPause(page, 1800, 3200);
    const guard = await inspectPageGuard(page);
    if (guard.blocked) {
      handedOff = true;
      await task.handOff();
      emit({ ok: false, risk: guard });
      return;
    }
    await gentleScroll(page, 1, "read job header");
    const clicked = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll("a, button")).find((el) =>
        /立即沟通|继续沟通/.test((el.textContent || "").trim()),
      );
      if (!btn) return false;
      btn.click();
      return true;
    });
    if (!clicked) {
      emit({ ok: false, error: "未在职位页找到「立即沟通 / 继续沟通」按钮" });
      return;
    }
    await humanPause(page, 2200, 3800);
    const guard2 = await inspectPageGuard(page);
    if (guard2.blocked) {
      handedOff = true;
      await task.handOff();
      emit({ ok: false, risk: guard2 });
      return;
    }
    if (INPUT.action === "greet" && INPUT.message) {
      const editor = await page.waitForSelector("#chat-input, .chat-input, textarea[placeholder*='消息']", { timeout: 10000 }).catch(() => null);
      if (!editor) {
        emit({ ok: false, error: "已打开沟通，但未定位到聊天输入框" });
        return;
      }
      await page.click("#chat-input, .chat-input, textarea[placeholder*='消息']", { label: "focus chat message box" });
      await humanPause(page, 400, 900);
      await humanType(page, INPUT.message);
      await humanPause(page, 500, 1100);
      await page.keyboard.press("Enter");
      await humanPause(page, 1200, 2000);
    }
    if (INPUT.action === "send_resume") {
      const sent = await page.evaluate(() => {
        const trigger = Array.from(document.querySelectorAll("button, a, span")).find((el) =>
          /发简历|发送简历/.test((el.textContent || "").trim()),
        );
        if (!trigger) return false;
        trigger.click();
        return true;
      });
      if (!sent) {
        emit({ ok: false, error: "未在聊天窗口找到「发简历」按钮，请在 Ego Lite 中确认" });
        return;
      }
      await humanPause(page, 1200, 2200);
    }
    emit({ ok: true });
    return;
  }

  // exchange_wechat or sync_chat via chat inbox page
  await page.goto("https://www.zhipin.com/web/geek/chat", { timeout: 45000 });
  await humanPause(page, 2200, 3600);
  const guard = await inspectPageGuard(page);
  if (guard.blocked) {
    handedOff = true;
    await task.handOff();
    emit({ ok: false, risk: guard });
    return;
  }
  const matched = await page.evaluate(({ bossName, company }) => {
    const nodes = Array.from(document.querySelectorAll(".geek-item, .friend-content, .user-list li"));
    const target = nodes.find((el) => {
      const t = el.textContent || "";
      return (bossName && t.includes(bossName)) || (company && t.includes(company));
    });
    if (!target) return false;
    target.click();
    return true;
  }, { bossName: INPUT.bossName, company: INPUT.company });
  if (!matched) {
    emit({ ok: false, error: "未在 Boss 消息列表中找到对应招聘者会话" });
    return;
  }
  await humanPause(page, 1600, 2800);

  if (INPUT.action === "exchange_wechat") {
    const clicked = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll("button, a, span")).find((el) =>
        /换微信|交换微信/.test((el.textContent || "").trim()),
      );
      if (!btn) return false;
      btn.click();
      return true;
    });
    if (!clicked) {
      emit({ ok: false, error: "未找到「换微信」按钮" });
      return;
    }
    await humanPause(page, 1000, 1800);
    emit({ ok: true });
    return;
  }

  const messages = await page.evaluate(() => {
    return Array.from(document.querySelectorAll(".message-item, .item-myself, .item-friend"))
      .slice(-25)
      .map((m) => {
        const cls = String(m.className || "");
        const isSelf = cls.includes("myself") || cls.includes("self");
        const text = (m.querySelector(".text, .message-text, .msg-text")?.textContent || m.textContent || "").trim();
        return text ? { role: isSelf ? "me" : "recruiter", text } : null;
      })
      .filter(Boolean);
  });
  emit({ ok: true, messages });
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
    risk?: { blocked: boolean; code: string; message: string };
    messages?: Array<{ role: "me" | "recruiter"; text: string }>;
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

  if (action === "greet") {
    meta.greeted = true;
    fm.boss_meta = meta;
    store.saveRecord(rec);
    store.appendConversationMessage(opportunityId, {
      role: "me",
      channel: "boss",
      content: message?.trim() || "[Ego Lite] 已点击「立即沟通」发起打招呼",
    });
    return { ok: true, message: message?.trim() ? "已通过 Ego Lite 发送打招呼消息" : "已通过 Ego Lite 发起沟通" };
  }

  if (action === "send_resume") {
    meta.applied = true;
    fm.boss_meta = meta;
    store.saveRecord(rec);
    store.appendConversationMessage(opportunityId, {
      role: "me",
      channel: "boss",
      content: "[Ego Lite] 已触发发送简历操作",
    });
    return { ok: true, message: "已通过 Ego Lite 触发发送简历" };
  }

  if (action === "exchange_wechat") {
    meta.wechat_requested = true;
    fm.boss_meta = meta;
    store.saveRecord(rec);
    store.appendConversationMessage(opportunityId, {
      role: "me",
      channel: "boss",
      content: "[Ego Lite] 已触发交换微信请求",
    });
    return { ok: true, message: "已通过 Ego Lite 发起交换微信请求" };
  }

  const existingTexts = new Set(rec.sections.conversation.map((m) => `${m.role}:${m.content}`));
  let added = 0;
  for (const m of res.messages ?? []) {
    if (!m.text || existingTexts.has(`${m.role}:${m.text}`)) continue;
    store.appendConversationMessage(opportunityId, {
      role: m.role,
      channel: "boss",
      content: m.text,
    });
    added += 1;
  }
  return { ok: true, message: `已通过 Ego Lite 同步聊天记录（新增 ${added} 条）` };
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
