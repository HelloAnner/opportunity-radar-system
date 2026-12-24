import { z } from "zod";
import { isSideHustleTrack, parseProjectBudget } from "../core/simhash.js";
import type { RadarStore } from "../core/store.js";
import type { HardFilterConfig, OpportunityRecord, PoolTier } from "../core/types.js";
import { evaluateHardFilter } from "./hardFilter.js";

const LlmScorePayloadSchema = z.object({
  fit_score: z.number().min(0).max(100),
  company_en: z.string().optional().default(""),
  title_en: z.string().optional().default(""),
  city_en: z.string().optional().default(""),
  salary_en: z.string().optional().default(""),
  job_type_en: z.string().optional().default(""),
  boss_title_en: z.string().optional().default(""),
  pros: z.array(z.string()).max(4).default([]),
  red_flags: z.array(z.string()).max(3).default([]),
  open_questions: z.array(z.string()).max(3).default([]),
  triage_summary: z.string().default(""),
});

export type LlmScorePayload = z.infer<typeof LlmScorePayloadSchema>;

export interface QueueProcessReport {
  processed: number;
  hard_filtered_out: number;
  promoted_to_kanban: number;
  archived_low_score: number;
  promoted_ids: string[];
}

export interface LlmClientConfig {
  provider: "openai" | "anthropic" | "none";
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  embeddingModel?: string;
}

export function resolveLlmConfig(): LlmClientConfig {
  const dashscopeKey = process.env.DASHSCOPE_API_KEY?.trim();
  if (dashscopeKey) {
    const rawBase = process.env.DASHSCOPE_BASE_URL?.trim() || process.env.LLM_BASE_URL?.trim();
    const baseUrl =
      rawBase && rawBase.includes("dashscope")
        ? rawBase.replace(/\/+$/, "")
        : "https://dashscope.aliyuncs.com/compatible-mode/v1";
    return {
      provider: "openai",
      apiKey: dashscopeKey,
      baseUrl,
      model: process.env.DASHSCOPE_MODEL?.trim() || process.env.LLM_MODEL?.trim() || "qwen4-max",
      embeddingModel:
        process.env.LLM_EMBEDDING_MODEL?.trim() || "qwen3.7-text-embedding-flash",
    };
  }

  const openaiKey = process.env.LLM_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim();
  if (openaiKey) {
    return {
      provider: "openai",
      apiKey: openaiKey,
      baseUrl: (process.env.LLM_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
      model: process.env.LLM_MODEL || process.env.LLM_MODEL_NAME || "gpt-4o-mini",
      embeddingModel: process.env.LLM_EMBEDDING_MODEL || "text-embedding-3-small",
    };
  }
  const anthropicKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (anthropicKey) {
    return {
      provider: "anthropic",
      apiKey: anthropicKey,
      baseUrl: (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, ""),
      model: process.env.LLM_MODEL || "claude-3-5-haiku-latest",
    };
  }
  return { provider: "none" };
}

export async function callLlmText(
  systemPrompt: string,
  userPrompt: string,
  opts?: {
    jsonMode?: boolean;
    timeoutMs?: number;
    enableSearch?: boolean;
    searchStrategy?: "turbo" | "max" | "agent";
    enableThinking?: boolean;
  },
): Promise<string | null> {
  const cfg = resolveLlmConfig();
  if (cfg.provider === "none" || !cfg.apiKey) return null;

  const isDashScope = Boolean(cfg.baseUrl?.includes("dashscope"));
  const useSearch = Boolean(opts?.enableSearch && isDashScope);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 60_000);
  try {
    if (cfg.provider === "openai") {
      const body: Record<string, unknown> = {
        model: cfg.model,
        temperature: 0.2,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      };
      if (useSearch) {
        // DashScope qwen4-max returns "[1]" when response_format=json_object or enable_citation=true
        // is combined with enable_search. Request raw JSON via prompt instead.
        body.enable_search = true;
        body.enable_thinking = opts?.enableThinking ?? false;
        body.search_options = {
          enable_source: true,
          forced_search: true,
          search_strategy: opts?.searchStrategy ?? "max",
        };
      } else if (opts?.jsonMode) {
        body.response_format = { type: "json_object" };
      }
      const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return json.choices?.[0]?.message?.content ?? null;
    }

    // Anthropic Messages API
    const res = await fetch(`${cfg.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": cfg.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: 1024,
        temperature: 0.2,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}`);
    const json = (await res.json()) as {
      content?: Array<{ type: string; text?: string }>;
    };
    const textPart = json.content?.find((c) => c.type === "text")?.text;
    return textPart ?? null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLlmModels(): Promise<{
  ok: boolean;
  base_url?: string;
  active_model?: string;
  embedding_model?: string;
  models: string[];
  error?: string;
}> {
  const cfg = resolveLlmConfig();
  if (cfg.provider !== "openai" || !cfg.apiKey || !cfg.baseUrl) {
    return { ok: false, models: [], error: `Unsupported or unconfigured provider: ${cfg.provider}` };
  }
  const res = await fetch(`${cfg.baseUrl}/models`, {
    headers: { authorization: `Bearer ${cfg.apiKey}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    return {
      ok: false,
      base_url: cfg.baseUrl,
      active_model: cfg.model,
      embedding_model: cfg.embeddingModel,
      models: [],
      error: `Models HTTP ${res.status}`,
    };
  }
  const json = (await res.json()) as { data?: Array<{ id?: string }> };
  const models = (json.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id));
  return {
    ok: true,
    base_url: cfg.baseUrl,
    active_model: cfg.model,
    embedding_model: cfg.embeddingModel,
    models,
  };
}

export async function callLlmEmbedding(
  input: string | string[],
  opts?: { model?: string; timeoutMs?: number; batchSize?: number },
): Promise<number[][] | null> {
  const cfg = resolveLlmConfig();
  if (cfg.provider !== "openai" || !cfg.apiKey || !cfg.baseUrl) return null;
  const model = opts?.model || cfg.embeddingModel || "qwen3.7-text-embedding-flash";
  const items = (Array.isArray(input) ? input : [input]).map((s) => s.trim() || " ");
  if (items.length === 0) return [];

  // DashScope rejects batches > 20 items (and older models cap at 10); chunk conservatively at 10
  const batchSize = Math.max(1, Math.min(10, opts?.batchSize ?? 10));
  const out: number[][] = [];
  for (let offset = 0; offset < items.length; offset += batchSize) {
    const chunk = items.slice(offset, offset + batchSize);
    const res = await fetch(`${cfg.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({ model, input: chunk }),
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 20_000),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`Embeddings HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 180)}` : ""}`);
    }
    const json = (await res.json()) as {
      data?: Array<{ embedding?: number[]; index?: number }>;
    };
    const vectors = (json.data ?? [])
      .slice()
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((d) => d.embedding ?? []);
    out.push(...vectors);
  }
  return out;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

export async function verifyLlmConnection(): Promise<{
  ok: boolean;
  provider: string;
  base_url?: string;
  model?: string;
  embedding_model?: string;
  models_count: number;
  active_model_listed: boolean;
  chat_ok: boolean;
  chat_preview?: string;
  embedding_ok: boolean;
  embedding_dims?: number;
  error?: string;
}> {
  const cfg = resolveLlmConfig();
  if (cfg.provider === "none" || !cfg.apiKey) {
    return {
      ok: false,
      provider: cfg.provider,
      models_count: 0,
      active_model_listed: false,
      chat_ok: false,
      embedding_ok: false,
      error: "No LLM API key configured",
    };
  }

  try {
    const catalog = await fetchLlmModels();
    const activeModelListed = cfg.model ? catalog.models.includes(cfg.model) : false;
    const chatReply = await callLlmText(
      "Reply in 1 short sentence.",
      "Respond with: pong",
      { timeoutMs: 25_000 },
    );
    let embDims = 0;
    let embOk = false;
    try {
      const vecs = await callLlmEmbedding("opportunity radar connectivity check");
      embDims = vecs?.[0]?.length ?? 0;
      embOk = embDims > 0;
    } catch {
      embOk = false;
    }
    return {
      ok: Boolean(chatReply) && (catalog.ok || cfg.provider !== "openai"),
      provider: cfg.provider,
      base_url: cfg.baseUrl,
      model: cfg.model,
      embedding_model: cfg.embeddingModel,
      models_count: catalog.models.length,
      active_model_listed: activeModelListed,
      chat_ok: Boolean(chatReply),
      chat_preview: chatReply?.slice(0, 120),
      embedding_ok: embOk,
      embedding_dims: embDims || undefined,
    };
  } catch (err) {
    return {
      ok: false,
      provider: cfg.provider,
      base_url: cfg.baseUrl,
      model: cfg.model,
      embedding_model: cfg.embeddingModel,
      models_count: 0,
      active_model_listed: false,
      chat_ok: false,
      embedding_ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const CITY_ZH_TO_EN: Record<string, string> = {
  北京: "Beijing",
  上海: "Shanghai",
  杭州: "Hangzhou",
  深圳: "Shenzhen",
  广州: "Guangzhou",
  成都: "Chengdu",
  苏州: "Suzhou",
  南京: "Nanjing",
  武汉: "Wuhan",
  西安: "Xi'an",
  远程: "Remote",
};

const COMPANY_ZH_TO_EN: Record<string, string> = {
  腾讯: "Tencent",
  字节跳动: "ByteDance",
  阿里巴巴: "Alibaba",
  阿里巴巴集团: "Alibaba Group",
  蚂蚁集团: "Ant Group",
  百度: "Baidu",
  美团: "Meituan",
  快手: "Kuaishou",
  小红书: "Xiaohongshu",
  科大讯飞: "iFLYTEK",
  华为: "Huawei",
  网易: "NetEase",
  智谱: "Zhipu AI",
  月之暗面: "Moonshot AI",
  稀宇科技: "MiniMax",
  阶跃星辰: "StepFun",
};

const BOSS_TITLE_ZH_TO_EN: Record<string, string> = {
  猎头顾问: "Executive Recruiter",
  招聘HR: "Recruiter / HR",
  招聘专员: "Recruiter",
  招聘者: "Hiring Contact",
  创始人: "Founder",
  联合创始人: "Co-Founder",
  技术总监: "Engineering Director",
  HR: "HR",
};

const INITIATED_ZH_TO_EN: Record<string, string> = {
  对方主动: "Boss Initiated",
  我主动: "You Initiated",
  投递: "Applied",
};

function translateCityDeterministically(raw?: string): string {
  const s = (raw ?? "").trim();
  if (!s || s === "unspecified") return "Unspecified";
  if (!/[\u4e00-\u9fff]/.test(s)) return s;
  let out = s;
  for (const [zh, en] of Object.entries(CITY_ZH_TO_EN)) {
    out = out.replaceAll(zh, en);
  }
  out = out.replace(/市|区|省/g, " ").replace(/\s+/g, " ").trim();
  return out;
}

function translateSalaryDeterministically(raw?: string): string {
  const s = (raw ?? "").trim();
  if (!s) return "";
  return s.replace(/[·*](\d+)\s*薪/g, " · $1 mos").replace(/面议/g, "Negotiable");
}

function formatEvaluationMarkdown(
  payload: LlmScorePayload,
  mode: "llm" | "heuristic_fallback",
): string {
  return [
    `- **Fit Score:** ${payload.fit_score}/100 (\`${mode}\`)`,
    `- **Role (EN):** ${payload.title_en || "N/A"} (${payload.company_en || "N/A"})`,
    `- **Summary:** ${payload.triage_summary}`,
    ...(payload.pros.length ? [`- **Pros:** ${payload.pros.join(" | ")}`] : []),
    ...(payload.red_flags.length ? [`- **Red Flags:** ${payload.red_flags.join(" | ")}`] : []),
    ...(payload.open_questions.length
      ? [`- **Open Questions:** ${payload.open_questions.join(" | ")}`]
      : []),
  ].join("\n");
}

function applyScoredPayloadToRecord(
  r: OpportunityRecord,
  payload: LlmScorePayload,
  mode: "llm" | "heuristic_fallback",
): void {
  const fm = r.frontmatter;
  fm.fit_score = payload.fit_score;
  fm.scorer_mode = mode;
  fm.company_en =
    payload.company_en?.trim() ||
    fm.company_en ||
    COMPANY_ZH_TO_EN[fm.company.trim()] ||
    (!/[\u4e00-\u9fff]/.test(fm.company) ? fm.company : undefined);
  fm.title_en =
    payload.title_en?.trim() ||
    fm.title_en ||
    (!/[\u4e00-\u9fff]/.test(fm.title) ? fm.title : undefined);
  fm.city_en = payload.city_en?.trim() || fm.city_en || translateCityDeterministically(fm.city);
  fm.salary_en =
    payload.salary_en?.trim() || fm.salary_en || translateSalaryDeterministically(fm.salary);
  fm.job_type_en = payload.job_type_en?.trim() || fm.job_type_en;

  if (fm.boss_meta) {
    if (payload.boss_title_en?.trim()) {
      fm.boss_meta.boss_title_en = payload.boss_title_en.trim();
    } else if (fm.boss_meta.boss_title && !fm.boss_meta.boss_title_en) {
      fm.boss_meta.boss_title_en = BOSS_TITLE_ZH_TO_EN[fm.boss_meta.boss_title] ?? fm.boss_meta.boss_title;
    }
    if (fm.boss_meta.initiated_by && !fm.boss_meta.initiated_by_en) {
      fm.boss_meta.initiated_by_en = INITIATED_ZH_TO_EN[fm.boss_meta.initiated_by] ?? fm.boss_meta.initiated_by;
    }
  }

  fm.pros = payload.pros;
  fm.red_flags = payload.red_flags;
  fm.open_questions = payload.open_questions;
  fm.triage_summary = payload.triage_summary;
  r.sections.evaluation = formatEvaluationMarkdown(payload, mode);
}

export function scoreHeuristically(
  rec: OpportunityRecord,
  store: RadarStore,
): LlmScorePayload {
  const rubric = store.config.loadRubric();
  const fm = rec.frontmatter;
  const corpus = `${fm.company} ${fm.title} ${fm.city} ${fm.salary} ${rec.sections.description}`.toLowerCase();

  let score = rubric.base_score;
  const pros: string[] = [];
  const redFlags: string[] = [];

  const isSideHustle = isSideHustleTrack(fm.track);
  for (const sig of rubric.positive_signals) {
    if (corpus.includes(sig.keyword.toLowerCase())) {
      score += sig.weight;
      if (pros.length < 3) pros.push(`${sig.label} (${sig.keyword})`);
    }
  }
  for (const sig of rubric.negative_signals) {
    if (isSideHustle && (sig.keyword === "外包" || sig.keyword === "驻场")) continue;
    if (corpus.includes(sig.keyword.toLowerCase())) {
      score += sig.weight;
      if (redFlags.length < 2) redFlags.push(`${sig.label} (${sig.keyword})`);
    }
  }

  if (isSideHustle) {
    const sidePositives = [
      { keyword: "automation", weight: 10, label: "Automation workflow fit" },
      { keyword: "workflow", weight: 8, label: "Workflow tooling" },
      { keyword: "bounty", weight: 9, label: "Paid bounty" },
      { keyword: "freelance", weight: 7, label: "Freelance / contract friendly" },
      { keyword: "contract", weight: 7, label: "Contract engagement" },
      { keyword: "part-time", weight: 6, label: "Part-time compatible" },
      { keyword: "定制", weight: 8, label: "Custom dev project" },
      { keyword: "自动化", weight: 10, label: "Automation demand" },
      { keyword: "插件", weight: 7, label: "Plugin/extension build" },
      { keyword: "兼职", weight: 6, label: "Side-hustle compatible" },
    ];
    for (const sig of sidePositives) {
      if (corpus.includes(sig.keyword)) {
        score += sig.weight;
        if (pros.length < 3) pros.push(`${sig.label} (${sig.keyword})`);
      }
    }
    const sideNegatives = [
      { keyword: "equity only", weight: -30, label: "Unpaid equity-only" },
      { keyword: "unpaid", weight: -35, label: "Unpaid work" },
      { keyword: "免费", weight: -25, label: "Unpaid/free request" },
      { keyword: "毕设", weight: -30, label: "Student homework/thesis" },
    ];
    for (const sig of sideNegatives) {
      if (corpus.includes(sig.keyword)) {
        score += sig.weight;
        if (redFlags.length < 2) redFlags.push(`${sig.label} (${sig.keyword})`);
      }
    }
    const budget = parseProjectBudget(`${fm.salary} ${fm.title} ${rec.sections.description.slice(0, 1200)}`);
    if (
      (budget.hourlyUsd && budget.hourlyUsd.max >= 50) ||
      (budget.fixedUsd && budget.fixedUsd.max >= 1000) ||
      (budget.fixedRmb && budget.fixedRmb.max >= 5000)
    ) {
      score += 10;
      if (pros.length < 3 && budget.summary) pros.unshift(`Budget meets target (${budget.summary})`);
    }
  }

  if (fm.providers.length > 1) {
    score += rubric.bonuses.cross_source_match;
    pros.unshift(`Cross-source verified (${fm.providers.join(" + ")})`);
  }
  if (fm.sighting_age_days <= 7) {
    score += rubric.bonuses.fresh_posting_under_7d;
  }
  if (fm.priority === "high" || fm.priority === "watchlist_override") {
    score += rubric.bonuses.high_priority_rule;
  }
  if (!fm.salary) {
    redFlags.push("Compensation band undisclosed in raw listing");
  }
  if (fm.ghost_job) {
    score -= 20;
    redFlags.push(`Posted >45 days (${fm.sighting_age_days}d) — check if still active`);
  }

  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  const companyEn = COMPANY_ZH_TO_EN[fm.company.trim()] || fm.company_en || fm.company;
  const cityEn = translateCityDeterministically(fm.city);
  const salaryEn = translateSalaryDeterministically(fm.salary);
  const openQuestions: string[] = isSideHustle
    ? [
        "What is the exact deliverable scope, acceptance criteria, and target timeline?",
        "What is the confirmed budget / hourly cap and payment milestone structure?",
      ]
    : [
        `What is the exact team size and ownership boundary for this role at ${companyEn}?`,
        "Is this a newly funded headcount or a backfill, and what is the comp band?",
      ];

  const triageSummary =
    pros.length > 0
      ? `Rubric match ${clamped}/100: ${pros.slice(0, 2).join("; ")}.`
      : `Rubric score ${clamped}/100 across ${fm.track} track.`;

  return {
    fit_score: clamped,
    company_en: companyEn,
    title_en: fm.title_en || (!/[\u4e00-\u9fff]/.test(fm.title) ? fm.title : ""),
    city_en: cityEn,
    salary_en: salaryEn,
    job_type_en: fm.job_type_en || "",
    boss_title_en:
      fm.boss_meta?.boss_title ? (BOSS_TITLE_ZH_TO_EN[fm.boss_meta.boss_title] ?? "") : "",
    pros: pros.slice(0, 3),
    red_flags: redFlags.slice(0, 2),
    open_questions: openQuestions,
    triage_summary: triageSummary,
  };
}

export async function scoreOpportunity(
  rec: OpportunityRecord,
  store: RadarStore,
): Promise<{ payload: LlmScorePayload; mode: "llm" | "heuristic_fallback" }> {
  const cv = store.config.loadCv();
  const rubricRaw = store.config.loadRubricRaw();
  const fm = rec.frontmatter;

  const isSideHustle = isSideHustleTrack(fm.track);
  const llmConfig = resolveLlmConfig();
  if (llmConfig.provider !== "none") {
    try {
      const systemPrompt = isSideHustle
        ? [
            "You are a terse Principal AI/Full-Stack Independent Consultant & Forward Deployed Engineer (FDE) evaluating side-hustle, part-time, freelance, contract, and paid-bounty opportunities.",
            "Target sweet spot: online/remote FDE (Forward Deployed Engineer / AI 解决方案落地), AI Agent, LLM workflow automation, MCP/tooling, custom developer tools, TypeScript/Python full-stack project delivery, and remote hourly/fixed-price projects.",
            "Target commercial bar: Global >= $50/hr or >= $1,000 fixed; China >= ¥5,000 fixed. Undisclosed budget is OK if scope is concrete and client looks credible, but score low (<50) if it looks like unpaid/equity-only, low-ball student homework, spam/crypto-airdrop, pure job-seeker self-promotion, or requires full-time onsite presence.",
            "Return ONLY valid JSON. Write pros, red_flags, open_questions, and triage_summary in natural, concise Chinese (keep standard English tech terms like Agent, MCP, RAG, TypeScript, Python, n8n, USD, Bounty intact).",
            "Also populate company_en, title_en, city_en, salary_en, job_type_en, boss_title_en in English for structured interoperability.",
            "Required JSON keys:",
            "fit_score (0-100 integer),",
            "company_en (English client/org/repo name),",
            "title_en (English project/role title),",
            "city_en (English location, e.g. 'Remote (Global)' or 'Remote (China)'),",
            "salary_en (English budget/rate string e.g. '$60-$90/hr' or '$2,000 fixed' or '' if undisclosed),",
            "job_type_en ('Contract' | 'Freelance' | 'Bounty' | 'Part-time' | 'Full-time'),",
            "boss_title_en (Client contact role if known, else ''),",
            "pros (up to 3 concise Chinese bullets covering tech fit, budget/rate quality, and delivery leverage),",
            "red_flags (up to 2 concrete Chinese risks such as vague scope, low budget, payment risk, or full-time lock-in),",
            "open_questions (2 specific Chinese scoping/pricing questions to ask the client before quoting),",
            "triage_summary (1 crisp Chinese sentence: whether worth pursuing and why).",
          ].join(" ")
        : [
            "You are a terse Principal-Engineer career triage evaluator.",
            "Return ONLY valid JSON. Write pros, red_flags, open_questions, and triage_summary in natural, concise Chinese (keep standard English tech terms like Agent, MCP, RAG, K8s, TypeScript, SRE, Go, Python intact).",
            "Also populate company_en, title_en, city_en, salary_en, job_type_en, boss_title_en in English for structured interoperability.",
            "Required JSON keys:",
            "fit_score (0-100 integer),",
            "company_en (English company name),",
            "title_en (English role title),",
            "city_en (English city/location),",
            "salary_en (English comp string or '' if empty),",
            "job_type_en ('Full-time' | 'Part-time' | 'Intern' | 'Contract' or ''),",
            "boss_title_en (English recruiter title if given, else ''),",
            "pros (up to 3 concise Chinese bullets with concrete JD/CV overlaps),",
            "red_flags (up to 2 concrete Chinese risks),",
            "open_questions (2 specific Chinese screening questions),",
            "triage_summary (1 crisp Chinese sentence).",
          ].join(" ");
      const userPrompt = [
        "=== CANDIDATE CV ===",
        cv.slice(0, 2500),
        "",
        "=== RUBRIC ===",
        rubricRaw.slice(0, 1500),
        "",
        "=== OPPORTUNITY ===",
        `Company: ${fm.company}`,
        `Title: ${fm.title}`,
        `City: ${fm.city} | Salary: ${fm.salary || "Undisclosed"} | Providers: ${fm.providers.join(", ")}`,
        fm.boss_meta?.boss_title ? `Recruiter Title: ${fm.boss_meta.boss_title}` : "",
        `Sighting age: ${fm.sighting_age_days}d | Track: ${fm.track}`,
        `JD:\n${rec.sections.description.slice(0, 3000)}`,
      ]
        .filter(Boolean)
        .join("\n");

      const raw = await callLlmText(systemPrompt, userPrompt, { jsonMode: true });
      if (raw) {
        const cleaned = raw.replace(/^```json\s*/i, "").replace(/\s*```$/, "").trim();
        const parsed = LlmScorePayloadSchema.parse(JSON.parse(cleaned));
        return { payload: parsed, mode: "llm" };
      }
    } catch {
      // Fall through cleanly to deterministic heuristic scorer
    }
  }

  return { payload: scoreHeuristically(rec, store), mode: "heuristic_fallback" };
}

function hasCjk(text?: string): boolean {
  return Boolean(text && /[\u4e00-\u9fff]/.test(text));
}

/**
 * Re-evaluates / translates structured fields on existing active cards (`02_kanban`, `03_pool`, `04_dossiers`)
 * into clean English while preserving raw JD, conversation logs, and current stage verbatim.
 */
export async function localizeActiveCardsToEnglish(
  store: RadarStore,
  opts?: { force?: boolean; concurrency?: number },
): Promise<{ total: number; updated: number; llm_used: number }> {
  const active = [
    ...store.listByStage("02_kanban"),
    ...store.listByStage("03_pool"),
    ...store.listByStage("04_dossiers"),
  ];
  const targets = opts?.force
    ? active
    : active.filter((r) => {
        const fm = r.frontmatter;
        return (
          !fm.title_en ||
          !fm.company_en ||
          !fm.city_en ||
          hasCjk(fm.title_en) ||
          hasCjk(fm.triage_summary) ||
          fm.pros.some(hasCjk) ||
          fm.red_flags.some(hasCjk) ||
          fm.scorer_mode === "heuristic_fallback"
        );
      });

  let updated = 0;
  let llmUsed = 0;
  const concurrency = Math.max(1, Math.min(6, opts?.concurrency ?? 5));

  for (let i = 0; i < targets.length; i += concurrency) {
    const batch = targets.slice(i, i + concurrency);
    await Promise.all(
      batch.map(async (rec) => {
        const { payload, mode } = await scoreOpportunity(rec, store);
        applyScoredPayloadToRecord(rec, payload, mode);
        store.saveRecord(rec);
        updated += 1;
        if (mode === "llm") llmUsed += 1;
      }),
    );
  }

  return { total: active.length, updated, llm_used: llmUsed };
}

function findRuleHardFilter(store: RadarStore, ruleId: string): HardFilterConfig | undefined {
  const cfg = store.config.loadProvidersConfig().providers;
  const allRules = [
    ...cfg.hiring_radar.rules,
    ...cfg.boss_ego_lite.rules,
    ...cfg.freelance_feeds.rules,
    ...cfg.upwork_ego_lite.rules,
    ...cfg.csv_import.rules,
    ...cfg.url_watch.rules,
  ];
  return allRules.find((r) => r.id === ruleId)?.hard_filter;
}

export async function processQueue(
  store: RadarStore,
  hooks?: {
    onPromotedToKanban?: (rec: OpportunityRecord) => Promise<void>;
    resolveCompanyTier?: (rec: OpportunityRecord) => PoolTier | undefined;
  },
): Promise<QueueProcessReport> {
  const queued = store.listByStage("01_queue");
  const rubric = store.config.loadRubric();
  const report: QueueProcessReport = {
    processed: 0,
    hard_filtered_out: 0,
    promoted_to_kanban: 0,
    archived_low_score: 0,
    promoted_ids: [],
  };

  // Phase 1: Zero-token deterministic hard filter (synchronous)
  const survivors: OpportunityRecord[] = [];
  for (const rec of queued) {
    report.processed += 1;
    const ruleFilter = findRuleHardFilter(store, rec.frontmatter.rule_id);
    const hf = evaluateHardFilter(rec, store, ruleFilter);

    if (!hf.passed) {
      store.dropOpportunity(rec.frontmatter.id, hf.reason ?? "hard_filter_rejected", "hard_filter");
      report.hard_filtered_out += 1;
      continue;
    }
    survivors.push(rec);
  }

  // Phase 2: Bounded-concurrency LLM scoring (4x faster on large batches)
  const concurrency = 4;
  for (let i = 0; i < survivors.length; i += concurrency) {
    const batch = survivors.slice(i, i + concurrency);
    const scored = await Promise.all(
      batch.map(async (rec) => ({
        rec,
        result: await scoreOpportunity(rec, store),
      })),
    );

    for (const { rec, result: { payload, mode } } of scored) {
      const pass =
        payload.fit_score >= rubric.kanban_threshold ||
        rec.frontmatter.priority === "watchlist_override";

      if (pass) {
        const presetTier = hooks?.resolveCompanyTier?.(rec);
        const moved = store.moveStage(rec.frontmatter.id, "02_kanban", (r) => {
          applyScoredPayloadToRecord(r, payload, mode);
          if (presetTier) r.frontmatter.pool_tier = presetTier;
          r.frontmatter.status = presetTier === "target" ? "watching" : "pending_hitl";
        });
        report.promoted_to_kanban += 1;
        report.promoted_ids.push(moved.frontmatter.id);
        store.emitActivity({
          type: "score",
          opportunity_id: moved.frontmatter.id,
          message: `Scored ${payload.fit_score}/100 (${mode}) -> 02_kanban: ${moved.frontmatter.company_en || moved.frontmatter.company} — ${moved.frontmatter.title_en || moved.frontmatter.title}`,
        });
        if (hooks?.onPromotedToKanban) {
          await hooks.onPromotedToKanban(moved).catch(() => {});
        }
      } else {
        store.moveStage(rec.frontmatter.id, "99_archive", (r) => {
          r.frontmatter.status = "archived";
          applyScoredPayloadToRecord(r, payload, mode);
          r.frontmatter.archive_reason = `below_score_threshold:${payload.fit_score}<${rubric.kanban_threshold}`;
        });
        report.archived_low_score += 1;
      }
    }
  }

  return report;
}
