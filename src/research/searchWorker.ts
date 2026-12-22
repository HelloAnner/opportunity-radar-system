import { z } from "zod";
import type { RadarStore } from "../core/store.js";
import type { CompanyIntel, OpportunityRecord } from "../core/types.js";
import { callLlmText, resolveLlmConfig } from "../pipeline/llmScorer.js";
import { CompanyCache } from "./companyCache.js";
import { validateAndFormatEvidence } from "./evidenceValidator.js";
import { runBoundedWebSearches, type WebSearchHit } from "./webSearch.js";

const MAX_SEARCH_CALLS = 6;
const WALL_TIMEOUT_MS = 90_000;
const AUTO_RESEARCH_CONCURRENCY = 2;

export interface ResearchHooks {
  onDossierReady?: (rec: OpportunityRecord) => Promise<void>;
}

export interface ResearchOptions {
  /** When false, enrich the card in place (e.g. stay in 02_kanban) instead of moving to 04_dossiers. */
  moveToDossiers?: boolean;
  /** Skip emitting Telegram dossier reply when auto-enriching background inbox cards. */
  silent?: boolean;
  /** Bypass local `data/companies/` cache and force a fresh paid Web Search. */
  force?: boolean;
}

const DashScopeIntelSchema = z.object({
  resolved_company: z.string().optional().default(""),
  nature_tag: z.string().optional().default(""),
  nature: z.string().optional().default(""),
  status_tag: z.string().optional().default(""),
  status: z.string().optional().default(""),
  reputation_tag: z.string().optional().default(""),
  reputation: z.string().optional().default(""),
  trend_tag: z.string().optional().default(""),
  future_trend: z.string().optional().default(""),
  summary: z.string().optional().default(""),
  suggested_tier: z.enum(["target", "warmup", "normal", "avoid"]).optional(),
  tier_reason: z.string().optional().default(""),
  questions: z.array(z.string()).max(4).optional().default([]),
  sources: z
    .array(
      z.object({
        title: z.string().optional().default(""),
        url: z.string().optional().default(""),
      }),
    )
    .optional()
    .default([]),
});

type DashScopeIntel = z.infer<typeof DashScopeIntelSchema>;

function isDashScopeSearchAvailable(): boolean {
  const cfg = resolveLlmConfig();
  return cfg.provider === "openai" && Boolean(cfg.apiKey && cfg.baseUrl?.includes("dashscope"));
}

function parseJsonObjectLoose(raw: string): unknown | null {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const candidates = [trimmed];
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      // try next candidate
    }
  }
  return null;
}

function safeHttpUrl(raw?: string): string | null {
  const s = (raw ?? "").trim();
  if (!/^https?:\/\/\S+$/i.test(s)) return null;
  try {
    const u = new URL(s);
    return u.hostname.includes(".") ? u.toString() : null;
  } catch {
    return null;
  }
}

function formatStructuredDossierMarkdown(
  rec: OpportunityRecord,
  intel: DashScopeIntel,
  validSources: Array<{ title: string; url: string }>,
): string {
  const fm = rec.frontmatter;
  const resolvedClean = intel.resolved_company.trim();
  const companyLine = resolvedClean
    ? `**${resolvedClean}**${resolvedClean !== fm.company ? `（岗位原标：${fm.company}）` : ""}`
    : `**${fm.company.trim()}**`;

  const lines = [
    `> 自动背调主体：${companyLine} · 评估时间：${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`,
    "",
    `### 1. 公司性质${intel.nature_tag ? `（${intel.nature_tag}）` : ""}`,
    intel.nature || "未核实 — 需人工进一步确认。",
    "",
    `### 2. 当前状态${intel.status_tag ? `（${intel.status_tag}）` : ""}`,
    intel.status || "未核实 — 需人工进一步确认。",
    "",
    `### 3. 行业风评与口碑${intel.reputation_tag ? `（${intel.reputation_tag}）` : ""}`,
    intel.reputation || "未核实 — 需人工进一步确认。",
    "",
    `### 4. 未来趋势与风险${intel.trend_tag ? `（${intel.trend_tag}）` : ""}`,
    intel.future_trend || "未核实 — 需人工进一步确认。",
  ];

  if (intel.summary) {
    lines.push("", "### 5. 综合判断", intel.summary);
  }

  if (intel.questions.length > 0) {
    lines.push(
      "",
      `### ${intel.summary ? "6" : "5"}. 建议面试/沟通反问`,
      ...intel.questions.map((q, i) => `- **Q${i + 1}:** ${q}`),
    );
  }

  if (validSources.length > 0) {
    lines.push(
      "",
      "### 参考来源",
      ...validSources.map((s, i) => `- [${i + 1}] [${s.title || s.url}](${s.url})`),
    );
  }

  return lines.join("\n");
}

function buildFourAngleQueries(rec: OpportunityRecord): string[] {
  const fm = rec.frontmatter;
  const company = fm.company_intel?.resolved_company || fm.company;
  const title = fm.title;
  const city = fm.city && fm.city !== "unspecified" ? fm.city : "";

  return [
    `"${company}" funding OR layoffs OR product launch 2025 2026`,
    `"${company}" engineering culture reviews tech stack`,
    `"${company}" "${title}" ${city} salary compensation`.trim(),
    `"${company}" "${title}" interview OR team`.trim(),
  ];
}

function synthesizeDeterministicDossier(
  rec: OpportunityRecord,
  hits: WebSearchHit[],
  originCount: number,
): string {
  const fm = rec.frontmatter;
  const srcIndex = (idx: number) => `[src:${originCount + idx + 1}]`;

  const bizHits = hits
    .filter((h) => /funding|layoff|launch|series|revenue|融资|裁员|发布/i.test(`${h.title} ${h.snippet} ${h.query}`))
    .slice(0, 2);
  const cultureHits = hits
    .filter((h) => /culture|review|engineering|stack|评价|加班|团队/i.test(`${h.title} ${h.snippet} ${h.query}`))
    .slice(0, 2);
  const compHits = hits
    .filter((h) => /salary|comp|pay|offer|薪资|薪酬/i.test(`${h.title} ${h.snippet} ${h.query}`))
    .slice(0, 2);

  const fmtHits = (subset: WebSearchHit[]) => {
    if (subset.length === 0) return "- 未核实 — 需人工进一步确认（本次检索上限内未命中公开来源）。";
    return subset
      .map((h) => {
        const idx = hits.indexOf(h);
        return `- **${h.title}**: ${h.snippet || "见链接来源。"} ${srcIndex(idx)}`;
      })
      .join("\n");
  };

  const crossNote =
    fm.providers.length > 1
      ? `已通过 **${fm.providers.join(" + ")}** 多渠道交叉命中。`
      : `单渠道来源 **${fm.provider}**（首次发现距今 ${fm.sighting_age_days} 天${fm.ghost_job ? " — >45天僵尸岗预警" : ""}）。`;

  return [
    "### 1. 信号与新鲜度判断",
    `- ${crossNote}${originCount > 0 ? " [src:1]" : ""}`,
    `- 初筛分数：**${fm.fit_score ?? "N/A"}/100** | 轨道：\`${fm.track}\` | 城市：${fm.city} | 薪资：${fm.salary || "未标明"}。`,
    "",
    "### 2. 业务与融资进展",
    fmtHits(bizHits),
    "",
    "### 3. 工程文化与团队信号",
    fmtHits(cultureHits),
    "",
    "### 4. 岗位真实性与薪酬对标",
    fmtHits(compHits),
    "",
    "### 5. 建议切入角度与 3 个反问问题",
    `- 结合 \`profile/cv.md\` 中的真实工程成果沟通 **${fm.company} — ${fm.title}**。`,
    `- **Q1:** 该 HC 是 2026 年新增编制还是替补，前 90 天核心交付是什么？`,
    `- **Q2:** 团队当前最核心的技术瓶颈是什么？`,
    `- **Q3:** 该职级的架构话语权、值班/出差频率和总包结构如何？`,
  ].join("\n");
}

export class PostPoolResearchWorker {
  readonly companyCache: CompanyCache;
  private readonly inFlight = new Map<string, Promise<OpportunityRecord>>();
  private readonly pendingQueue: string[] = [];
  private readonly queuedSet = new Set<string>();
  private activeAutoCount = 0;

  constructor(
    private readonly store: RadarStore,
    private readonly hooks?: ResearchHooks,
  ) {
    this.companyCache = new CompanyCache(
      store.paths.companiesDir,
      () => store.config.loadAliases(),
    );
  }

  /**
   * Queue an opportunity for non-blocking background Web Search research in place
   * (leaves the card in its current stage, e.g. 02_kanban).
   */
  enqueueAutoResearch(id: string): void {
    const rec = this.store.get(id);
    if (!rec) return;
    if (rec.frontmatter.research_status === "done" && rec.frontmatter.company_intel?.nature) return;
    if (this.inFlight.has(id) || this.queuedSet.has(id)) return;
    this.queuedSet.add(id);
    this.pendingQueue.push(id);
    this.drainAutoQueue();
  }

  backfillUnresearched(opts?: { sourceKind?: string; limit?: number; force?: boolean }): string[] {
    const targets = [
      ...this.store.listByStage("02_kanban"),
      ...this.store.listByStage("03_pool"),
    ].filter((r) => {
      if (opts?.sourceKind === "chat_inbox" && r.frontmatter.boss_meta?.source_kind !== "chat_inbox") {
        return false;
      }
      if (opts?.sourceKind === "job_search" && r.frontmatter.boss_meta?.source_kind === "chat_inbox") {
        return false;
      }
      if (!opts?.force && r.frontmatter.research_status === "done" && r.frontmatter.company_intel?.nature) {
        return false;
      }
      return true;
    });

    // Prioritize chat_inbox cards & higher fit_score first so active recruiter greetings populate fastest
    targets.sort((a, b) => {
      const aChat = a.frontmatter.boss_meta?.source_kind === "chat_inbox" ? 1 : 0;
      const bChat = b.frontmatter.boss_meta?.source_kind === "chat_inbox" ? 1 : 0;
      if (aChat !== bChat) return bChat - aChat;
      return (b.frontmatter.fit_score ?? 0) - (a.frontmatter.fit_score ?? 0);
    });

    const selected = opts?.limit ? targets.slice(0, opts.limit) : targets;
    const ids = selected.map((r) => r.frontmatter.id);
    for (const id of ids) {
      if (opts?.force) {
        const rec = this.store.get(id);
        if (rec) {
          rec.frontmatter.research_status = "pending";
          this.store.saveRecord(rec);
        }
      }
      this.queuedSet.add(id);
      if (!this.pendingQueue.includes(id)) this.pendingQueue.push(id);
    }
    this.drainAutoQueue();
    return ids;
  }

  getQueueStatus(): { queued: number; running: number; active_ids: string[] } {
    return {
      queued: this.pendingQueue.length,
      running: this.inFlight.size,
      active_ids: Array.from(this.inFlight.keys()),
    };
  }

  private drainAutoQueue(): void {
    while (this.activeAutoCount < AUTO_RESEARCH_CONCURRENCY && this.pendingQueue.length > 0) {
      const nextId = this.pendingQueue.shift()!;
      this.queuedSet.delete(nextId);
      const rec = this.store.get(nextId);
      if (!rec) continue;
      this.activeAutoCount += 1;
      void this.researchById(nextId, { moveToDossiers: false, silent: true })
        .catch(() => {
          // Error already persisted to record & activity log
        })
        .finally(() => {
          this.activeAutoCount -= 1;
          this.drainAutoQueue();
        });
    }
  }

  researchById(id: string, opts?: ResearchOptions): Promise<OpportunityRecord> {
    const existing = this.inFlight.get(id);
    if (existing) return existing;

    const moveToDossiers = opts?.moveToDossiers ?? true;
    const promise = this.runResearch(id, moveToDossiers, opts?.silent ?? false, opts?.force ?? false).finally(() => {
      this.inFlight.delete(id);
    });
    this.inFlight.set(id, promise);
    return promise;
  }

  private async runDashScopeAutoResearch(
    rec: OpportunityRecord,
  ): Promise<{
    intel: CompanyIntel;
    questions: string[];
    validSources: Array<{ title: string; url: string }>;
    dossierMarkdown: string;
    sourcesMarkdown: string;
    citations: number;
    synthesizer: string;
  } | null> {
    const cfg = resolveLlmConfig();
    if (!isDashScopeSearchAvailable()) return null;

    const fm = rec.frontmatter;
    const convExcerpt = rec.sections.conversation
      .slice(0, 6)
      .map((m) => `[${m.role}]: ${m.content.slice(0, 260)}`)
      .join("\n");

    const systemPrompt = [
      "你是一位资深工程技术顾问，负责基于实时联网搜索对招聘公司做客观、克制的自动背调评估。",
      "必须先识别岗位背后的【真实公司主体】（尤其是猎头代招或匿名公司，例如「某中型人工智能公司」在 JD 或沟通记录中往往会点出真实公司名称）。",
      "如果确实无法确认具体公司名称，请明确写「未公开/待核实」，并围绕已知线索评估。",
      "严格基于联网搜索结果输出事实，严禁编造融资额、上市时间、URL 或未检索到的负面传闻。",
      "请只输出一个合法 JSON 对象（不要包含 Markdown 代码块、不要输出多余解释），字段严格如下：",
      JSON.stringify({
        resolved_company: "真实公司全称或简称（如未公开则标注）",
        nature_tag: "简短性质标签（2-8字，如：科技集团子公司 / 上市大厂 / 创业独角兽 / 外包驻场 / 猎头代招 / 零售甲方 / 国企信创）",
        nature: "公司性质与业务定位评估（母公司/股权、自研产品还是外包交付、行业定位，1-3句精炼中文）",
        status_tag: "简短状态标签（2-8字，如：增资扩张中 / 稳健运营 / 融资早期 / 收缩调整 / 状态待查）",
        status: "当前经营、融资、资本变更、产品落地与招聘活跃状态（1-3句精炼中文，含可查年份）",
        reputation_tag: "简短风评标签（2-8字，如：口碑较好 / 技术导向 / 风评两极 / 高压加班 / 评价较少）",
        reputation: "行业风评、工程文化口碑、作息/管理常见反馈或公开争议（1-3句精炼中文，无证据则写明）",
        trend_tag: "简短趋势标签（2-8字，如：战略加码 / 稳步增长 / 赛道内卷 / 转型承压 / 待观察）",
        future_trend: "未来1-3年趋势判断：赛道景气度、AI布局与竞争壁垒、主要风险点（1-3句精炼中文）",
        summary: "一句话总结该公司是否值得投入精力深聊及核心注意点",
        suggested_tier: "target | warmup | normal | avoid（重点保护大厂/战略子公司/独角兽填 target；自研成长期适合早期练手填 warmup；外包驻场/纯销售/偏离主线填 avoid；其余填 normal）",
        tier_reason: "一句话说明分层建议理由",
        questions: ["针对该公司真实状况的 2-3 个尖锐但礼貌的反问问题"],
        sources: [{ title: "来源标题", url: "仅填联网检索到的真实 https URL，没有则留空数组" }],
      }),
    ].join("\n");

    const userPrompt = [
      `岗位原标公司: ${fm.company}`,
      `岗位名称: ${fm.title}`,
      `城市: ${fm.city} | 薪资: ${fm.salary || "未公开"} | 来源: ${fm.providers.join(", ")}`,
      fm.boss_meta?.boss_name ? `联系人: ${fm.boss_meta.boss_name}${fm.boss_meta.boss_title ? ` (${fm.boss_meta.boss_title})` : ""}` : "",
      fm.url ? `岗位链接: ${fm.url}` : "",
      "",
      "=== 岗位描述 / JD ===",
      rec.sections.description.slice(0, 2600),
      ...(convExcerpt ? ["", "=== 沟通记录线索 ===", convExcerpt] : []),
    ]
      .filter(Boolean)
      .join("\n");

    const raw = await callLlmText(systemPrompt, userPrompt, {
      timeoutMs: 75_000,
      enableSearch: true,
      searchStrategy: "max",
      enableThinking: false,
    }).catch(() => null);

    if (!raw) return null;
    const parsedJson = parseJsonObjectLoose(raw);
    if (!parsedJson) return null;

    const parsed = DashScopeIntelSchema.safeParse(parsedJson);
    if (!parsed.success) return null;
    const d = parsed.data;
    if (!d.nature && !d.status && !d.reputation && !d.future_trend) return null;

    const seen = new Set<string>();
    const validSources: Array<{ title: string; url: string }> = [];
    for (const s of d.sources) {
      const cleanUrl = safeHttpUrl(s.url);
      if (!cleanUrl || seen.has(cleanUrl)) continue;
      seen.add(cleanUrl);
      validSources.push({ title: s.title.trim() || cleanUrl, url: cleanUrl });
    }

    const originUrls = [fm.url, ...fm.alternate_urls].filter(Boolean);
    const sourceLines: string[] = [];
    for (const u of originUrls) sourceLines.push(`- [岗位原链接] ${u}`);
    for (const s of validSources) sourceLines.push(`- [${s.title}] ${s.url}`);

    const intel: CompanyIntel = {
      resolved_company: d.resolved_company.trim() || undefined,
      nature_tag: d.nature_tag.trim() || undefined,
      nature: d.nature.trim() || undefined,
      status_tag: d.status_tag.trim() || undefined,
      status: d.status.trim() || undefined,
      reputation_tag: d.reputation_tag.trim() || undefined,
      reputation: d.reputation.trim() || undefined,
      trend_tag: d.trend_tag.trim() || undefined,
      future_trend: d.future_trend.trim() || undefined,
      summary: d.summary.trim() || undefined,
      suggested_tier: d.suggested_tier,
      tier_reason: d.tier_reason.trim() || undefined,
      evaluated_at: new Date().toISOString(),
      search_mode: "dashscope_web_search",
    };

    return {
      intel,
      questions: d.questions,
      validSources,
      dossierMarkdown: formatStructuredDossierMarkdown(rec, d, validSources),
      sourcesMarkdown: sourceLines.length > 0 ? sourceLines.join("\n") : "_No sources._",
      citations: originUrls.length + validSources.length,
      synthesizer: `${cfg.provider}:${cfg.model}`,
    };
  }

  private async runResearch(
    id: string,
    moveToDossiers: boolean,
    silent: boolean,
    forceRefresh = false,
  ): Promise<OpportunityRecord> {
    const rec = this.store.get(id);
    if (!rec) throw new Error(`Opportunity not found: ${id}`);
    const startMs = Date.now();
    const prevStatus = rec.frontmatter.status;

    try {
      // Step 0: Check local incremental company cache (`data/companies/`) before ANY paid Web Search!
      if (!forceRefresh) {
        const cached = this.companyCache.lookupForOpportunity(rec);
        if (cached && this.companyCache.isFresh(cached)) {
          const hit = this.companyCache.formatCachedDossier(rec, cached);
          this.companyCache.recordHit(cached.frontmatter.company_key, [
            rec.frontmatter.company,
            ...(rec.frontmatter.company_en ? [rec.frontmatter.company_en] : []),
          ]);
          const applyCachePatch = (r: OpportunityRecord) => {
            r.frontmatter.status = moveToDossiers ? "dossier_ok" : prevStatus;
            r.frontmatter.research_status = "done";
            r.frontmatter.company_intel = hit.intel;
            r.frontmatter.research_budget_used = {
              searches: 0,
              latency_sec: 0,
              citations: hit.citations,
              search_backend: "company_cache",
              synthesizer: cached.frontmatter.synthesizer || "company_cache",
            };
            r.sections.dossier = hit.dossierMarkdown;
            r.sections.sources = hit.sourcesMarkdown;
          };
          const cachedRec = moveToDossiers
            ? this.store.moveStage(id, "04_dossiers", applyCachePatch)
            : (() => {
                const latest = this.store.get(id) ?? rec;
                applyCachePatch(latest);
                this.store.saveRecord(latest);
                return latest;
              })();

          this.store.emitActivity({
            type: "research_done",
            opportunity_id: id,
            message: `命中公司背调缓存 (${cached.filename}, 0 次外部搜索): ${cached.frontmatter.canonical_name}`,
          });
          if (!silent && this.hooks?.onDossierReady) {
            await this.hooks.onDossierReady(cachedRec).catch(() => {});
          }
          return cachedRec;
        }
      }

      if (moveToDossiers) {
        rec.frontmatter.status = "researching";
      }
      rec.frontmatter.research_status = "running";
      this.store.saveRecord(rec);
      this.store.emitActivity({
        type: "research_start",
        opportunity_id: id,
        message: `${moveToDossiers ? "跟进背调" : "自动异步背调"}${forceRefresh ? "(强制刷新)" : ""}已启动: ${rec.frontmatter.company} — ${rec.frontmatter.title}`,
      });

      // Primary path: DashScope qwen4-max native Web Search (enable_search: true)
      const dashResult = await this.runDashScopeAutoResearch(rec);
      if (dashResult) {
        const latencySec = Number(((Date.now() - startMs) / 1000).toFixed(1));
        const savedCache = this.companyCache.upsertFromResearch({
          rawCompany: rec.frontmatter.company,
          extraAliases: rec.frontmatter.company_en ? [rec.frontmatter.company_en] : [],
          intel: dashResult.intel,
          questions: dashResult.questions,
          sources: dashResult.validSources,
          synthesizer: dashResult.synthesizer,
          reason: forceRefresh ? "手动强制刷新" : "自动联网检索",
        });
        const intelWithCache: CompanyIntel = savedCache
          ? {
              ...dashResult.intel,
              cache_key: savedCache.frontmatter.company_key,
              cache_file: savedCache.filename,
              cache_hit: false,
            }
          : dashResult.intel;

        const applyPatch = (r: OpportunityRecord) => {
          r.frontmatter.status = moveToDossiers ? "dossier_ok" : prevStatus;
          r.frontmatter.research_status = "done";
          r.frontmatter.company_intel = intelWithCache;
          r.frontmatter.research_budget_used = {
            searches: 1,
            latency_sec: latencySec,
            citations: dashResult.citations,
            search_backend: "dashscope_web_search",
            synthesizer: dashResult.synthesizer,
          };
          r.sections.dossier = dashResult.dossierMarkdown;
          r.sections.sources = dashResult.sourcesMarkdown;
        };

        const finalRec = moveToDossiers
          ? this.store.moveStage(id, "04_dossiers", applyPatch)
          : (() => {
              const latest = this.store.get(id) ?? rec;
              applyPatch(latest);
              this.store.saveRecord(latest);
              return latest;
            })();

        this.store.emitActivity({
          type: "research_done",
          opportunity_id: id,
          message: `自动背调完成 (qwen4-max Web Search, ${latencySec}s) [${dashResult.intel.nature_tag || "已评估"} / ${dashResult.intel.trend_tag || ""}]: ${dashResult.intel.resolved_company || finalRec.frontmatter.company}`,
        });

        if (!silent && this.hooks?.onDossierReady) {
          await this.hooks.onDossierReady(finalRec).catch(() => {});
        }
        return finalRec;
      }

      // Fallback path: bounded external search engines (Tavily / Brave / Serper / DuckDuckGo)
      const queries = buildFourAngleQueries(rec);
      const searchResult = await runBoundedWebSearches(queries, {
        maxCalls: MAX_SEARCH_CALLS,
        wallTimeoutMs: WALL_TIMEOUT_MS,
      });

      const originUrls = [rec.frontmatter.url, ...rec.frontmatter.alternate_urls].filter(Boolean);
      const llmCfg = resolveLlmConfig();
      let rawDossier = "";
      let synthesizer = "evidence_template";

      if (llmCfg.provider !== "none") {
        const cv = this.store.config.loadCv();
        const catalogLines: string[] = [];
        let idx = 1;
        for (const u of originUrls) {
          catalogLines.push(`[src:${idx++}] Original listing: ${u}`);
        }
        for (const h of searchResult.hits) {
          catalogLines.push(`[src:${idx++}] ${h.title} (${h.url}) — ${h.snippet}`);
        }

        const systemPrompt = [
          "You are a Principal Engineer preparing an evidence-backed company & role intelligence brief.",
          "LANGUAGE RULE: Write EVERY heading, sentence, and bullet strictly in natural, concise Chinese (keep standard English tech terms, URLs, and product names intact).",
          "STRICT EVIDENCE RULES: Every factual claim MUST end with an inline citation [src:N] matching a provided source index.",
          "If a section lacks retrieved evidence, write exactly: 未核实 — 需人工进一步确认。",
          "Do NOT fabricate salaries, funding amounts, or headcount. Output crisp Markdown with 5 numbered H3 sections: 1. 信号与新鲜度判断, 2. 业务与融资进展, 3. 工程文化与团队信号, 4. 岗位真实性与薪酬对标, 5. 建议切入角度与 3 个反问问题。",
        ].join(" ");

        const userPrompt = [
          `Company: ${rec.frontmatter.company} (canonical: ${rec.frontmatter.company_norm})`,
          `Position: ${rec.frontmatter.title} | City: ${rec.frontmatter.city} | Salary: ${rec.frontmatter.salary || "Undisclosed"}`,
          `Providers: ${rec.frontmatter.providers.join(", ")} | Sighting Age: ${rec.frontmatter.sighting_age_days}d`,
          "",
          "=== JD EXCERPT ===",
          rec.sections.description.slice(0, 2200),
          "",
          "=== CANDIDATE CV ===",
          cv.slice(0, 1800),
          "",
          "=== RETRIEVED SOURCES ===",
          catalogLines.length > 0 ? catalogLines.join("\n") : "(No web hits returned)",
        ].join("\n");

        const llmOut = await callLlmText(systemPrompt, userPrompt, { timeoutMs: 45_000 }).catch(
          () => null,
        );
        if (llmOut) {
          rawDossier = llmOut;
          synthesizer = `${llmCfg.provider}:${llmCfg.model}`;
        }
      }

      if (!rawDossier) {
        rawDossier = synthesizeDeterministicDossier(rec, searchResult.hits, originUrls.length);
      }

      const validated = validateAndFormatEvidence(rawDossier, originUrls, searchResult.hits);
      const latencySec = Number(((Date.now() - startMs) / 1000).toFixed(1));
      const applyFallbackPatch = (r: OpportunityRecord) => {
        r.frontmatter.status = moveToDossiers ? "dossier_ok" : prevStatus;
        r.frontmatter.research_status = "done";
        r.frontmatter.research_budget_used = {
          searches: searchResult.queries_executed,
          latency_sec: latencySec,
          citations: validated.validCitationCount,
          search_backend: searchResult.backend,
          synthesizer,
        };
        r.sections.dossier = validated.markdown;
        r.sections.sources = validated.sourcesMarkdown;
      };

      const promoted = moveToDossiers
        ? this.store.moveStage(id, "04_dossiers", applyFallbackPatch)
        : (() => {
            const latest = this.store.get(id) ?? rec;
            applyFallbackPatch(latest);
            this.store.saveRecord(latest);
            return latest;
          })();

      this.store.emitActivity({
        type: "research_done",
        opportunity_id: id,
        message: `Dossier ready (${searchResult.queries_executed} searches, ${validated.validCitationCount} sources, ${latencySec}s) -> ${promoted.frontmatter.stage}: ${promoted.frontmatter.company} — ${promoted.frontmatter.title}`,
      });

      if (!silent && this.hooks?.onDossierReady) {
        await this.hooks.onDossierReady(promoted).catch(() => {});
      }

      return promoted;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const latest = this.store.get(id);
      if (latest) {
        latest.frontmatter.research_status = "failed";
        if (moveToDossiers) latest.frontmatter.status = "pool_queued";
        else latest.frontmatter.status = prevStatus;
        latest.sections.dossier = `Research failed: ${msg}\n\nRetry via Web UI or Telegram.`;
        this.store.saveRecord(latest);
      }
      this.store.emitActivity({
        type: "research_error",
        opportunity_id: id,
        message: `Research failed for ${id}: ${msg}`,
      });
      throw err;
    }
  }

  async processPendingPool(): Promise<number> {
    const poolItems = this.store
      .listByStage("03_pool")
      .filter((r) => r.frontmatter.research_status === "pending");
    let done = 0;
    for (const item of poolItems) {
      try {
        await this.researchById(item.frontmatter.id, { moveToDossiers: true });
        done += 1;
      } catch {
        // Error already logged to activity + frontmatter
      }
    }
    return done;
  }
}
