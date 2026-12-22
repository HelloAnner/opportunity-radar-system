import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { normalizeCompany, shortHash } from "../core/simhash.js";
import type { RadarStore } from "../core/store.js";
import type { CompanyAliasesConfig, CompanyIntel, OpportunityRecord, PoolTier } from "../core/types.js";

const DEFAULT_TTL_DAYS = Math.max(1, Number(process.env.COMPANY_CACHE_TTL_DAYS ?? 30) || 30);

export interface CompanySourceRef {
  title: string;
  url: string;
}

export interface CompanyProfileFrontmatter {
  company_key: string;
  canonical_name: string;
  aliases: string[];
  nature_tag?: string;
  nature?: string;
  status_tag?: string;
  status?: string;
  reputation_tag?: string;
  reputation?: string;
  trend_tag?: string;
  future_trend?: string;
  summary?: string;
  tier?: PoolTier;
  tier_reason?: string;
  questions: string[];
  sources: CompanySourceRef[];
  search_mode?: "dashscope_web_search" | "external_search";
  synthesizer?: string;
  first_researched_at: string;
  last_researched_at: string;
  expires_at: string;
  search_count: number;
  cache_hits: number;
}

export interface CompanyProfileRecord {
  frontmatter: CompanyProfileFrontmatter;
  history: string[];
  filePath: string;
  filename: string;
}

export interface CompanyCacheStats {
  companies_cached: number;
  total_searches_executed: number;
  total_cache_hits_saved: number;
  ttl_days: number;
  companies_dir: string;
}

const ANONYMOUS_PATTERNS = [
  /未公开/,
  /待核实/,
  /推定/,
  /某[中大小型知名著名头部]+/,
  /unnamed/i,
  /unknown[_\s]*company/i,
  /^猎头代招/,
  /^boss直聘猎头$/i,
  /工商全称待核/,
];

export function stripHeadhunterSuffix(name: string): string {
  return name
    .replace(/[（(]\s*(?:boss直聘猎头|猎头代招|猎头)\s*[)）]/gi, "")
    .replace(/\s*·\s*猎头.*$/, "")
    .trim();
}

export function isAnonymousCompanyName(raw?: string): boolean {
  const s = stripHeadhunterSuffix((raw ?? "").trim());
  if (!s || s.length < 2) return true;
  if (/^某.+公司/.test(s)) return true;
  return ANONYMOUS_PATTERNS.some((re) => re.test(s));
}

function extractCoreEntityName(raw?: string): string {
  const s = stripHeadhunterSuffix((raw ?? "").trim());
  if (!s) return "";
  // Strip trailing parenthetical qualifiers like "（蚂蚁集团旗下...）" or "，依据..." when extracting key
  return s
    .split(/[——]|，依据|；/)[0]!
    .replace(/[（(][^()（）]{0,40}[)）]\s*$/g, "")
    .trim();
}

function safeSlug(key: string): string {
  const cleaned = key
    .toLowerCase()
    .replace(/[\/\\:*?"<>|.\s,，。、;；:：!！?？()（）\[\]【】]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  if (!cleaned) return `co_${shortHash(key, 10)}`;
  // Keep readable slug; append short hash only if very long
  return key.length > 48 ? `${cleaned}_${shortHash(key, 6)}` : cleaned;
}

function atomicWriteSync(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

function serializeCompanyMarkdown(
  fm: CompanyProfileFrontmatter,
  history: string[],
): string {
  const cleanFm = Object.fromEntries(
    Object.entries(fm).filter(([, v]) => v !== undefined),
  );
  const yamlStr = YAML.stringify(cleanFm, {
    lineWidth: 120,
    defaultStringType: "PLAIN",
  }).trimEnd();

  const tierLabel =
    fm.tier === "target"
      ? "重点暂存"
      : fm.tier === "warmup"
        ? "练手候选"
        : fm.tier === "avoid"
          ? "避雷"
          : fm.tier === "normal"
            ? "普通"
            : "未分类";
  const body: string[] = [
    `# ${fm.canonical_name}`,
    "",
    `> 公司键：\`${fm.company_key}\` · 分层：**${tierLabel}**${fm.tier_reason ? `（${fm.tier_reason}）` : ""} · 别名：${fm.aliases.join(" / ") || fm.canonical_name} · 已实查 ${fm.search_count} 次 · 缓存命中 ${fm.cache_hits} 次`,
    "",
    "## 公司画像",
    `### 1. 公司性质${fm.nature_tag ? `（${fm.nature_tag}）` : ""}`,
    fm.nature || "未核实 — 需人工进一步确认。",
    "",
    `### 2. 当前状态${fm.status_tag ? `（${fm.status_tag}）` : ""}`,
    fm.status || "未核实 — 需人工进一步确认。",
    "",
    `### 3. 行业风评与口碑${fm.reputation_tag ? `（${fm.reputation_tag}）` : ""}`,
    fm.reputation || "未核实 — 需人工进一步确认。",
    "",
    `### 4. 未来趋势与风险${fm.trend_tag ? `（${fm.trend_tag}）` : ""}`,
    fm.future_trend || "未核实 — 需人工进一步确认。",
  ];

  if (fm.summary) {
    body.push("", "### 5. 综合判断", fm.summary);
  }
  if (fm.questions.length > 0) {
    body.push(
      "",
      "## 建议反问",
      ...fm.questions.map((q, i) => `- **Q${i + 1}:** ${q}`),
    );
  }
  if (fm.sources.length > 0) {
    body.push(
      "",
      "## 参考来源",
      ...fm.sources.map((s, i) => `- [${i + 1}] [${s.title || s.url}](${s.url})`),
    );
  }
  body.push(
    "",
    "## 增量更新记录",
    ...(history.length > 0 ? history.map((h) => `- ${h}`) : ["- _暂无历史变更记录_"]),
    "",
  );

  return `---\n${yamlStr}\n---\n\n${body.join("\n")}`;
}

function parseCompanyMarkdown(raw: string, filePath: string): CompanyProfileRecord | null {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return null;
  const fm = YAML.parse(m[1] ?? "") as Partial<CompanyProfileFrontmatter>;
  if (!fm.company_key || !fm.canonical_name) return null;

  const body = m[2] ?? "";
  const histMatch = body.match(/## 增量更新记录\s*\n([\s\S]*)$/);
  const history: string[] = [];
  if (histMatch?.[1]) {
    for (const line of histMatch[1].split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith("- ") && !t.includes("_暂无历史变更记录_")) {
        history.push(t.slice(2).trim());
      }
    }
  }

  const now = new Date().toISOString();
  return {
    frontmatter: {
      company_key: fm.company_key,
      canonical_name: fm.canonical_name,
      aliases: Array.isArray(fm.aliases) ? fm.aliases.map(String) : [fm.canonical_name],
      nature_tag: fm.nature_tag,
      nature: fm.nature,
      status_tag: fm.status_tag,
      status: fm.status,
      reputation_tag: fm.reputation_tag,
      reputation: fm.reputation,
      trend_tag: fm.trend_tag,
      future_trend: fm.future_trend,
      summary: fm.summary,
      tier: fm.tier,
      tier_reason: fm.tier_reason,
      questions: Array.isArray(fm.questions) ? fm.questions.map(String) : [],
      sources: Array.isArray(fm.sources)
        ? fm.sources.filter((s): s is CompanySourceRef => Boolean(s && typeof s.url === "string"))
        : [],
      search_mode: fm.search_mode,
      synthesizer: fm.synthesizer,
      first_researched_at: fm.first_researched_at ?? now,
      last_researched_at: fm.last_researched_at ?? now,
      expires_at: fm.expires_at ?? new Date(Date.now() + DEFAULT_TTL_DAYS * 86_400_000).toISOString(),
      search_count: typeof fm.search_count === "number" ? fm.search_count : 1,
      cache_hits: typeof fm.cache_hits === "number" ? fm.cache_hits : 0,
    },
    history,
    filePath,
    filename: path.basename(filePath),
  };
}

function parseSourcesFromMarkdown(sourcesSection: string): CompanySourceRef[] {
  const out: CompanySourceRef[] = [];
  const seen = new Set<string>();
  for (const line of sourcesSection.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("-")) continue;
    if (trimmed.includes("[岗位原链接]") || trimmed.includes("[origin]") || trimmed.includes("[boss_ego_lite]") || trimmed.includes("[boss_agent_cli]") || trimmed.includes("[hiring_radar]")) {
      continue;
    }
    const urlMatch = trimmed.match(/(https?:\/\/\S+)/);
    if (!urlMatch) continue;
    const url = urlMatch[1]!.replace(/[)\]]+$/, "");
    if (seen.has(url)) continue;
    seen.add(url);
    const labelMatch = trimmed.match(/^-\s*\[([^\]]+)\]/);
    out.push({ title: labelMatch?.[1]?.trim() || url, url });
  }
  return out;
}

function parseQuestionsFromDossier(dossierSection: string): string[] {
  const out: string[] = [];
  for (const line of dossierSection.split(/\r?\n/)) {
    const m = line.trim().match(/^-\s*\*\*Q\d+:\*\*\s*(.+)$/);
    if (m?.[1]) out.push(m[1].trim());
  }
  return out;
}

export function classifyCompanyTierHeuristically(input: {
  canonical_name?: string;
  nature_tag?: string;
  nature?: string;
  status_tag?: string;
  trend_tag?: string;
  summary?: string;
}): { tier: PoolTier; reason: string } {
  const name = (input.canonical_name ?? "").toLowerCase();
  const tagText = `${input.canonical_name ?? ""} ${input.nature_tag ?? ""} ${input.status_tag ?? ""}`.toLowerCase();
  // Strip negated mentions like "非外包" / "并非驻场" / "避免沦为高级外包" before checking avoid keywords
  const positiveNature = `${input.nature ?? ""}`
    .toLowerCase()
    .replace(/(非|不是|并非|无|不属于|不同于|而非|免于|避免沦为|区分于)[^，。；、]{0,8}(外包|驻场|bpo|劳务派遣|销售|客服|中介)/g, "");

  // Avoid: genuine outsourcing, staffing, BPO, call center, small sales-only agencies
  if (
    /中电金信|快粉|shyftoff|vxi|lemon\.io|小微ai服务商|合伙人招商|人力外包|软件外包|劳务派遣|bpo|客服外包/.test(
      tagText,
    ) ||
    /(以|属于|本质是|主打|主营)(银行)?(驻场|外包|劳务派遣|销售型|bpo)/.test(positiveNature)
  ) {
    return { tier: "avoid", reason: "规则初分：外包/驻场/BPO/小微销售型服务商" };
  }

  // Target: public tech giants, strategic subsidiaries, unicorn/IPO leaders, frontier AI labs
  if (
    /上市大厂|科技大厂|科技集团子公司|上市ai大厂|ai大厂|独角兽|冲刺ipo|冲刺港股ipo|基础模型|alibaba|阿里巴巴|字节跳动|bytedance|腾讯|tencent|minimax|蚂蚁灵波|robbyant|xtransfer|ppio|科大讯飞|iflytek|吉利控股|ai云创业公司/.test(
      tagText,
    )
  ) {
    return { tier: "target", reason: "规则初分：大厂/战略子公司/独角兽/头部 AI，建议早期重点保护暂存" };
  }

  // Warmup: self-developed vertical product / growth startup / real engineering teams
  const warmupText = `${tagText} ${positiveNature}`;
  if (
    /自研|垂直设计|ai创业|早期创业|电商创业|财富管理|芯片|半导体|投资管理|saas|软件公司|ynab|mitre media|fluence/.test(
      warmupText,
    )
  ) {
    return { tier: "warmup", reason: "规则初分：自研产品/成长期团队，适合早期练手打磨面试" };
  }

  return { tier: "normal", reason: "规则初分：信息有限，归入普通待选" };
}

/**
 * File-backed incremental company research cache stored strictly under `data/companies/`.
 * One readable Markdown file per canonical company — zero database, prevents duplicate paid Web Searches.
 */
export class CompanyCache {
  private readonly records = new Map<string, CompanyProfileRecord>();
  private readonly aliasToKey = new Map<string, string>();
  private readonly ttlDays: number;

  constructor(
    private readonly companiesDir: string,
    private readonly getAliases: () => CompanyAliasesConfig,
    opts?: { ttlDays?: number },
  ) {
    this.ttlDays = opts?.ttlDays ?? DEFAULT_TTL_DAYS;
    fs.mkdirSync(this.companiesDir, { recursive: true });
    this.loadAll();
  }

  private canonicalizeKey(rawName: string): string {
    const core = extractCoreEntityName(rawName);
    return normalizeCompany(core || stripHeadhunterSuffix(rawName), this.getAliases());
  }

  private indexRecord(rec: CompanyProfileRecord): void {
    const key = rec.frontmatter.company_key;
    this.records.set(key, rec);
    this.aliasToKey.set(key.toLowerCase(), key);
    this.aliasToKey.set(this.canonicalizeKey(rec.frontmatter.canonical_name).toLowerCase(), key);
    for (const a of rec.frontmatter.aliases) {
      if (isAnonymousCompanyName(a)) continue;
      const cleanLower = stripHeadhunterSuffix(a).toLowerCase();
      if (cleanLower) this.aliasToKey.set(cleanLower, key);
      const norm = this.canonicalizeKey(a).toLowerCase();
      if (norm && norm !== "unknown_company") this.aliasToKey.set(norm, key);
    }
  }

  loadAll(): void {
    this.records.clear();
    this.aliasToKey.clear();
    if (!fs.existsSync(this.companiesDir)) return;
    for (const name of fs.readdirSync(this.companiesDir)) {
      if (!name.endsWith(".md")) continue;
      const fullPath = path.join(this.companiesDir, name);
      try {
        const raw = fs.readFileSync(fullPath, "utf8");
        const rec = parseCompanyMarkdown(raw, fullPath);
        if (rec) this.indexRecord(rec);
      } catch {
        // Ignore unreadable file rather than crashing startup
      }
    }
  }

  listAll(): CompanyProfileRecord[] {
    return Array.from(this.records.values()).sort((a, b) =>
      b.frontmatter.last_researched_at.localeCompare(a.frontmatter.last_researched_at),
    );
  }

  getStats(): CompanyCacheStats {
    let searches = 0;
    let hits = 0;
    for (const r of this.records.values()) {
      searches += r.frontmatter.search_count;
      hits += r.frontmatter.cache_hits;
    }
    return {
      companies_cached: this.records.size,
      total_searches_executed: searches,
      total_cache_hits_saved: hits,
      ttl_days: this.ttlDays,
      companies_dir: this.companiesDir,
    };
  }

  isFresh(rec: CompanyProfileRecord): boolean {
    const exp = Date.parse(rec.frontmatter.expires_at);
    return Number.isFinite(exp) && Date.now() < exp;
  }

  lookupByName(rawName?: string): CompanyProfileRecord | undefined {
    if (!rawName || isAnonymousCompanyName(rawName)) return undefined;
    const stripped = stripHeadhunterSuffix(rawName).toLowerCase();
    const core = extractCoreEntityName(rawName).toLowerCase();
    const norm = this.canonicalizeKey(rawName).toLowerCase();

    for (const candidate of [stripped, core, norm]) {
      if (!candidate || candidate === "unknown_company") continue;
      const key = this.aliasToKey.get(candidate);
      if (key && this.records.has(key)) return this.records.get(key);
    }
    return undefined;
  }

  lookupForOpportunity(rec: OpportunityRecord): CompanyProfileRecord | undefined {
    const fm = rec.frontmatter;
    return (
      this.lookupByName(fm.company_intel?.resolved_company) ||
      this.lookupByName(fm.company) ||
      this.lookupByName(fm.company_en)
    );
  }

  getTierForOpportunity(rec: OpportunityRecord): { tier: PoolTier; reason?: string } | undefined {
    const cached = this.lookupForOpportunity(rec);
    if (cached?.frontmatter.tier) {
      return { tier: cached.frontmatter.tier, reason: cached.frontmatter.tier_reason };
    }
    if (rec.frontmatter.pool_tier) {
      return { tier: rec.frontmatter.pool_tier };
    }
    return undefined;
  }

  setCompanyTier(
    keyOrName: string,
    tier: PoolTier,
    reason?: string,
  ): CompanyProfileRecord | undefined {
    const existing = this.records.get(keyOrName) || this.lookupByName(keyOrName);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    existing.frontmatter.tier = tier;
    existing.frontmatter.tier_reason = reason ?? "人工调整公司分层";
    existing.history.push(
      `[${now.slice(0, 16).replace("T", " ")}] 分层调整：${tier}${reason ? `（${reason}）` : ""}`,
    );
    existing.history = existing.history.slice(-20);
    atomicWriteSync(existing.filePath, serializeCompanyMarkdown(existing.frontmatter, existing.history));
    this.indexRecord(existing);
    return existing;
  }

  backfillPoolTiers(
    store: RadarStore,
    opts?: { force?: boolean },
  ): {
    companies_classified: number;
    cards_updated: number;
    by_tier: Record<PoolTier, number>;
  } {
    const byTier: Record<PoolTier, number> = { target: 0, warmup: 0, normal: 0, avoid: 0 };
    let companiesClassified = 0;

    for (const rec of this.records.values()) {
      const fm = rec.frontmatter;
      if (opts?.force || !fm.tier) {
        const auto = classifyCompanyTierHeuristically(fm);
        fm.tier = auto.tier;
        fm.tier_reason = auto.reason;
        rec.history.push(
          `[${new Date().toISOString().slice(0, 16).replace("T", " ")}] 零成本规则初分：${auto.tier}（${auto.reason}）`,
        );
        rec.history = rec.history.slice(-20);
        atomicWriteSync(rec.filePath, serializeCompanyMarkdown(fm, rec.history));
        this.indexRecord(rec);
        companiesClassified += 1;
      }
      byTier[fm.tier!] = (byTier[fm.tier!] ?? 0) + 1;
    }

    let cardsUpdated = 0;
    const active = [
      ...store.listByStage("02_kanban"),
      ...store.listByStage("03_pool"),
      ...store.listByStage("04_dossiers"),
    ];
    for (const card of active) {
      const cached = this.lookupForOpportunity(card);
      const tier = cached?.frontmatter.tier;
      if (!tier) continue;
      if (card.frontmatter.pool_tier && !opts?.force) continue;
      let changed = false;
      if (card.frontmatter.pool_tier !== tier) {
        card.frontmatter.pool_tier = tier;
        changed = true;
      }
      if (card.frontmatter.company_intel && !card.frontmatter.company_intel.suggested_tier) {
        card.frontmatter.company_intel.suggested_tier = tier;
        card.frontmatter.company_intel.tier_reason = cached?.frontmatter.tier_reason;
        changed = true;
      }
      if (card.frontmatter.stage === "02_kanban" && tier === "target" && card.frontmatter.status !== "watching") {
        card.frontmatter.status = "watching";
        changed = true;
      }
      if (changed) {
        store.saveRecord(card);
        cardsUpdated += 1;
      }
    }

    return { companies_classified: companiesClassified, cards_updated: cardsUpdated, by_tier: byTier };
  }

  recordHit(companyKey: string, extraAliases: string[] = []): CompanyProfileRecord | undefined {
    const rec = this.records.get(companyKey);
    if (!rec) return undefined;
    rec.frontmatter.cache_hits += 1;
    const aliasSet = new Set(rec.frontmatter.aliases);
    let dirty = true;
    for (const a of extraAliases) {
      const clean = stripHeadhunterSuffix(a);
      if (!clean || isAnonymousCompanyName(clean)) continue;
      aliasSet.add(clean);
    }
    if (dirty) {
      rec.frontmatter.aliases = Array.from(aliasSet);
      atomicWriteSync(rec.filePath, serializeCompanyMarkdown(rec.frontmatter, rec.history));
      this.indexRecord(rec);
    }
    return rec;
  }

  upsertFromResearch(params: {
    rawCompany: string;
    extraAliases?: string[];
    intel: CompanyIntel;
    questions?: string[];
    sources?: CompanySourceRef[];
    synthesizer?: string;
    incrementSearchCount?: boolean;
    reason?: string;
  }): CompanyProfileRecord | null {
    const resolved = (params.intel.resolved_company ?? "").trim();
    const candidateName = !isAnonymousCompanyName(resolved)
      ? resolved
      : !isAnonymousCompanyName(params.rawCompany)
        ? stripHeadhunterSuffix(params.rawCompany)
        : "";
    if (!candidateName) {
      // Never cache anonymous/headhunter placeholder companies under a shared key
      return null;
    }

    const existing =
      this.lookupByName(resolved) ||
      this.lookupByName(params.rawCompany) ||
      (params.extraAliases ?? []).map((a) => this.lookupByName(a)).find(Boolean);

    const companyKey = existing?.frontmatter.company_key ?? this.canonicalizeKey(candidateName);
    if (!companyKey || companyKey === "unknown_company") return null;

    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + this.ttlDays * 86_400_000).toISOString();
    const slug = existing?.filename.replace(/\.md$/, "") ?? safeSlug(companyKey);
    const filePath = existing?.filePath ?? path.join(this.companiesDir, `${slug}.md`);

    const aliasSet = new Set<string>(existing?.frontmatter.aliases ?? []);
    for (const a of [candidateName, params.rawCompany, ...(params.extraAliases ?? [])]) {
      const clean = stripHeadhunterSuffix(a);
      if (!clean || isAnonymousCompanyName(clean)) continue;
      aliasSet.add(clean);
      const core = extractCoreEntityName(clean);
      if (core && !isAnonymousCompanyName(core)) aliasSet.add(core);
    }

    // Incremental source merge (keep older verified sources + append new ones)
    const sourceMap = new Map<string, CompanySourceRef>();
    for (const s of [...(existing?.frontmatter.sources ?? []), ...(params.sources ?? [])]) {
      if (s.url && !sourceMap.has(s.url)) sourceMap.set(s.url, s);
    }

    const isUpdate = Boolean(existing);
    const nextSearchCount = existing
      ? existing.frontmatter.search_count + (params.incrementSearchCount === false ? 0 : 1)
      : params.incrementSearchCount === false
        ? 1
        : 1;

    const autoTier =
      params.intel.suggested_tier ||
      classifyCompanyTierHeuristically({
        canonical_name: isAnonymousCompanyName(resolved)
          ? existing?.frontmatter.canonical_name ?? candidateName
          : resolved,
        nature_tag: params.intel.nature_tag || existing?.frontmatter.nature_tag,
        nature: params.intel.nature || existing?.frontmatter.nature,
        status_tag: params.intel.status_tag || existing?.frontmatter.status_tag,
        trend_tag: params.intel.trend_tag || existing?.frontmatter.trend_tag,
        summary: params.intel.summary || existing?.frontmatter.summary,
      }).tier;
    const autoTierReason =
      params.intel.tier_reason ||
      existing?.frontmatter.tier_reason ||
      classifyCompanyTierHeuristically({
        canonical_name: candidateName,
        nature_tag: params.intel.nature_tag || existing?.frontmatter.nature_tag,
        nature: params.intel.nature || existing?.frontmatter.nature,
        status_tag: params.intel.status_tag || existing?.frontmatter.status_tag,
        trend_tag: params.intel.trend_tag || existing?.frontmatter.trend_tag,
        summary: params.intel.summary || existing?.frontmatter.summary,
      }).reason;

    const fm: CompanyProfileFrontmatter = {
      company_key: companyKey,
      canonical_name: isAnonymousCompanyName(resolved)
        ? existing?.frontmatter.canonical_name ?? candidateName
        : resolved,
      aliases: Array.from(aliasSet),
      nature_tag: params.intel.nature_tag || existing?.frontmatter.nature_tag,
      nature: params.intel.nature || existing?.frontmatter.nature,
      status_tag: params.intel.status_tag || existing?.frontmatter.status_tag,
      status: params.intel.status || existing?.frontmatter.status,
      reputation_tag: params.intel.reputation_tag || existing?.frontmatter.reputation_tag,
      reputation: params.intel.reputation || existing?.frontmatter.reputation,
      trend_tag: params.intel.trend_tag || existing?.frontmatter.trend_tag,
      future_trend: params.intel.future_trend || existing?.frontmatter.future_trend,
      summary: params.intel.summary || existing?.frontmatter.summary,
      tier: existing?.frontmatter.tier ?? autoTier,
      tier_reason: existing?.frontmatter.tier_reason ?? autoTierReason,
      questions:
        params.questions && params.questions.length > 0
          ? params.questions
          : existing?.frontmatter.questions ?? [],
      sources: Array.from(sourceMap.values()),
      search_mode: params.intel.search_mode ?? existing?.frontmatter.search_mode,
      synthesizer: params.synthesizer ?? existing?.frontmatter.synthesizer,
      first_researched_at: existing?.frontmatter.first_researched_at ?? params.intel.evaluated_at ?? now,
      last_researched_at: params.intel.evaluated_at ?? now,
      expires_at: expiresAt,
      search_count: nextSearchCount,
      cache_hits: existing?.frontmatter.cache_hits ?? 0,
    };

    const history = [...(existing?.history ?? [])];
    const tagSummary = [fm.nature_tag, fm.status_tag, fm.reputation_tag, fm.trend_tag]
      .filter(Boolean)
      .join(" / ");
    history.push(
      `[${fm.last_researched_at.slice(0, 16).replace("T", " ")}] ${params.reason ?? (isUpdate ? "增量更新" : "首次检索")}：${tagSummary || "已生成画像"}（来源 ${fm.sources.length} 条）`,
    );

    const record: CompanyProfileRecord = {
      frontmatter: fm,
      history: history.slice(-20),
      filePath,
      filename: path.basename(filePath),
    };
    atomicWriteSync(filePath, serializeCompanyMarkdown(record.frontmatter, record.history));
    this.indexRecord(record);
    return record;
  }

  /**
   * Builds a `CompanyIntel` + Markdown dossier directly from a cached `CompanyProfileRecord`.
   */
  formatCachedDossier(
    rec: OpportunityRecord,
    cached: CompanyProfileRecord,
  ): {
    intel: CompanyIntel;
    dossierMarkdown: string;
    sourcesMarkdown: string;
    citations: number;
  } {
    const cfm = cached.frontmatter;
    const fm = rec.frontmatter;
    const originUrls = [fm.url, ...fm.alternate_urls].filter(Boolean);
    const lines = [
      `> 命中本地公司背调缓存：\`data/companies/${cached.filename}\`（**0 次外部搜索** · 主体：**${cfm.canonical_name}**${cfm.canonical_name !== fm.company ? `，岗位原标：${fm.company}` : ""} · 评估于 ${cfm.last_researched_at.slice(0, 16).replace("T", " ")} UTC）`,
      "",
      `### 1. 公司性质${cfm.nature_tag ? `（${cfm.nature_tag}）` : ""}`,
      cfm.nature || "未核实 — 需人工进一步确认。",
      "",
      `### 2. 当前状态${cfm.status_tag ? `（${cfm.status_tag}）` : ""}`,
      cfm.status || "未核实 — 需人工进一步确认。",
      "",
      `### 3. 行业风评与口碑${cfm.reputation_tag ? `（${cfm.reputation_tag}）` : ""}`,
      cfm.reputation || "未核实 — 需人工进一步确认。",
      "",
      `### 4. 未来趋势与风险${cfm.trend_tag ? `（${cfm.trend_tag}）` : ""}`,
      cfm.future_trend || "未核实 — 需人工进一步确认。",
    ];
    if (cfm.summary) {
      lines.push("", "### 5. 综合判断", cfm.summary);
    }
    if (cfm.questions.length > 0) {
      lines.push(
        "",
        `### ${cfm.summary ? "6" : "5"}. 建议面试/沟通反问`,
        ...cfm.questions.map((q, i) => `- **Q${i + 1}:** ${q}`),
      );
    }
    if (cfm.sources.length > 0) {
      lines.push(
        "",
        "### 参考来源",
        ...cfm.sources.map((s, i) => `- [${i + 1}] [${s.title || s.url}](${s.url})`),
      );
    }

    const sourceLines: string[] = [];
    for (const u of originUrls) sourceLines.push(`- [岗位原链接] ${u}`);
    for (const s of cfm.sources) sourceLines.push(`- [${s.title || s.url}] ${s.url}`);

    return {
      intel: {
        resolved_company: cfm.canonical_name,
        nature_tag: cfm.nature_tag,
        nature: cfm.nature,
        status_tag: cfm.status_tag,
        status: cfm.status,
        reputation_tag: cfm.reputation_tag,
        reputation: cfm.reputation,
        trend_tag: cfm.trend_tag,
        future_trend: cfm.future_trend,
        summary: cfm.summary,
        evaluated_at: cfm.last_researched_at,
        search_mode: cfm.search_mode,
        cache_key: cfm.company_key,
        cache_file: cached.filename,
        cache_hit: true,
        suggested_tier: cfm.tier,
        tier_reason: cfm.tier_reason,
      },
      dossierMarkdown: lines.join("\n"),
      sourcesMarkdown: sourceLines.length > 0 ? sourceLines.join("\n") : "_No sources._",
      citations: originUrls.length + cfm.sources.length,
    };
  }

  /**
   * Zero-cost migration: seed `data/companies/` from already-researched opportunity cards,
   * then apply cached intel to any active card missing `company_intel` (0 paid API calls).
   */
  seedFromExistingCards(store: RadarStore): {
    seeded_files: number;
    skipped_anonymous: number;
    cards_backfilled_from_cache: number;
    stats: CompanyCacheStats;
  } {
    const allCards = store.listAll();
    const withIntel = allCards.filter(
      (r) => r.frontmatter.company_intel && r.frontmatter.company_intel.nature,
    );

    let seeded = 0;
    let skippedAnonymous = 0;
    const seenKeysInSeed = new Set<string>();

    for (const card of withIntel) {
      const fm = card.frontmatter;
      const ci = fm.company_intel!;
      const existing = this.lookupForOpportunity(card);
      const saved = this.upsertFromResearch({
        rawCompany: fm.company,
        extraAliases: fm.company_en ? [fm.company_en] : [],
        intel: ci,
        questions: parseQuestionsFromDossier(card.sections.dossier),
        sources: parseSourcesFromMarkdown(card.sections.sources),
        synthesizer: fm.research_budget_used?.synthesizer,
        incrementSearchCount: false,
        reason: existing ? "从已有卡片增量合并" : "从已有背调卡片初始化",
      });

      if (!saved) {
        skippedAnonymous += 1;
        continue;
      }

      if (!existing && !seenKeysInSeed.has(saved.frontmatter.company_key)) {
        seeded += 1;
        seenKeysInSeed.add(saved.frontmatter.company_key);
      } else if (existing) {
        // Record that another card shares this company
        saved.frontmatter.cache_hits += 1;
        atomicWriteSync(saved.filePath, serializeCompanyMarkdown(saved.frontmatter, saved.history));
        this.indexRecord(saved);
      }

      // Link card back to its cache file cleanly
      fm.company_intel = {
        ...ci,
        cache_key: saved.frontmatter.company_key,
        cache_file: saved.filename,
        cache_hit: Boolean(existing),
      };
      store.saveRecord(card);
    }

    // Now fill any active cards missing company_intel directly from the newly seeded cache!
    let backfilled = 0;
    const activeMissing = allCards.filter(
      (r) =>
        (r.frontmatter.stage === "02_kanban" ||
          r.frontmatter.stage === "03_pool" ||
          r.frontmatter.stage === "04_dossiers") &&
        !r.frontmatter.company_intel?.nature,
    );
    for (const card of activeMissing) {
      const cached = this.lookupForOpportunity(card);
      if (!cached) continue;
      const formatted = this.formatCachedDossier(card, cached);
      this.recordHit(cached.frontmatter.company_key, [
        card.frontmatter.company,
        ...(card.frontmatter.company_en ? [card.frontmatter.company_en] : []),
      ]);
      card.frontmatter.company_intel = formatted.intel;
      card.frontmatter.research_status = "done";
      card.frontmatter.research_budget_used = {
        searches: 0,
        latency_sec: 0,
        citations: formatted.citations,
        search_backend: "company_cache",
        synthesizer: cached.frontmatter.synthesizer || "company_cache",
      };
      card.sections.dossier = formatted.dossierMarkdown;
      card.sections.sources = formatted.sourcesMarkdown;
      store.saveRecord(card);
      backfilled += 1;
    }

    return {
      seeded_files: seeded,
      skipped_anonymous: skippedAnonymous,
      cards_backfilled_from_cache: backfilled,
      stats: this.getStats(),
    };
  }
}
