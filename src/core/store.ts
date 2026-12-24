import EventEmitter from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { ConfigManager } from "./config.js";
import { parseOpportunityMarkdown, serializeOpportunityMarkdown } from "./markdown.js";
import type { RadarPaths } from "./paths.js";
import {
  computeSimHash,
  normalizeCity,
  normalizeCompany,
  normalizeTitle,
  parseSalaryBoundsK,
  shortHash,
  simHashHammingDistance,
} from "./simhash.js";
import {
  STAGES,
  type ActivityEvent,
  type ConversationMessage,
  type FingerprintEntry,
  type OpportunityFrontmatter,
  type OpportunityRecord,
  type OpportunitySections,
  type PoolTier,
  type ProviderRuntimeState,
  type ProviderType,
  type RawLeadInput,
  type RejectPatternEntry,
  type RuleRunResult,
  type SightingEntry,
  type Stage,
} from "./types.js";

const SUPPRESS_DAYS = 90;
const GHOST_AGE_DAYS = 45;
const SIMHASH_CLUSTER_MAX_DIST = 6;
const MAX_IN_MEMORY_ACTIVITY = 300;

function atomicWriteSync(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
}

export interface IngestOutcome {
  action: "ingested" | "deduped" | "suppressed" | "cross_merged";
  opportunity?: OpportunityRecord;
  reason?: string;
}

export class RadarStore extends EventEmitter {
  private readonly records = new Map<string, OpportunityRecord>();
  private readonly hardKeyIndex = new Map<string, FingerprintEntry>();
  private readonly sightings = new Map<string, SightingEntry>();
  private readonly rejectPatterns = new Map<string, RejectPatternEntry>();
  private readonly companyRejectCounts = new Map<string, number>();
  private providerState: ProviderRuntimeState = {
    circuits: {},
    daily_counts: {},
    processed_csv_files: {},
    last_run_at: {},
    last_run_summary: {},
  };
  private recentActivity: ActivityEvent[] = [];

  constructor(
    public readonly paths: RadarPaths,
    public readonly config: ConfigManager,
  ) {
    super();
    this.ensureDirectories();
    this.hydrate();
  }

  ensureDirectories(): void {
    const dirs = [
      this.paths.dataDir,
      ...Object.values(this.paths.stages),
      this.paths.deadletterDir,
      this.paths.indexDir,
      this.paths.csvInputDir,
      this.paths.providersDataDir,
    ];
    for (const d of dirs) {
      fs.mkdirSync(d, { recursive: true });
    }
  }

  /**
   * Reload all Markdown opportunity files and JSON/JSONL index files into memory.
   */
  hydrate(): void {
    this.records.clear();
    this.hardKeyIndex.clear();
    this.sightings.clear();
    this.rejectPatterns.clear();
    this.companyRejectCounts.clear();

    // 1. Load fingerprints.jsonl (append-only; later lines override earlier ones)
    if (fs.existsSync(this.paths.fingerprintsFile)) {
      const lines = fs.readFileSync(this.paths.fingerprintsFile, "utf8").split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as FingerprintEntry;
          if (entry.hard_key) {
            this.hardKeyIndex.set(entry.hard_key, entry);
          }
        } catch {
          // Ignore corrupted tail line
        }
      }
    }

    // 2. Load sightings.json
    if (fs.existsSync(this.paths.sightingsFile)) {
      try {
        const obj = JSON.parse(fs.readFileSync(this.paths.sightingsFile, "utf8")) as Record<
          string,
          SightingEntry
        >;
        for (const [k, v] of Object.entries(obj)) {
          this.sightings.set(k, v);
        }
      } catch {
        // Start clean if unreadable
      }
    }

    // 2.5. Load reject_rules.json (auto-filter memory from "不考虑" decisions)
    if (fs.existsSync(this.paths.rejectRulesFile)) {
      try {
        const list = JSON.parse(
          fs.readFileSync(this.paths.rejectRulesFile, "utf8"),
        ) as RejectPatternEntry[];
        if (Array.isArray(list)) {
          for (const item of list) {
            const key = `${item.company_norm}|${item.title_norm}`;
            this.rejectPatterns.set(key, item);
            this.companyRejectCounts.set(
              item.company_norm,
              (this.companyRejectCounts.get(item.company_norm) ?? 0) + item.rejected_count,
            );
          }
        }
      } catch {
        // Ignore unreadable file
      }
    }

    // 3. Load provider_state.json
    if (fs.existsSync(this.paths.providerStateFile)) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(this.paths.providerStateFile, "utf8"),
        ) as Partial<ProviderRuntimeState>;
        this.providerState = {
          circuits: parsed.circuits ?? {},
          daily_counts: parsed.daily_counts ?? {},
          processed_csv_files: parsed.processed_csv_files ?? {},
          last_run_at: parsed.last_run_at ?? {},
          last_run_summary: parsed.last_run_summary ?? {},
        };
      } catch {
        // Keep defaults
      }
    }

    // 4. Load recent activity.jsonl
    this.recentActivity = [];
    if (fs.existsSync(this.paths.activityFile)) {
      const lines = fs.readFileSync(this.paths.activityFile, "utf8").split(/\r?\n/);
      const tail = lines.slice(-MAX_IN_MEMORY_ACTIVITY);
      for (const line of tail) {
        if (!line.trim()) continue;
        try {
          this.recentActivity.push(JSON.parse(line) as ActivityEvent);
        } catch {
          // Skip malformed line
        }
      }
    }

    // 5. Hydrate all 5 stage directories
    for (const stage of STAGES) {
      const dir = this.paths.stages[stage];
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".md")) continue;
        const fullPath = path.join(dir, name);
        try {
          const raw = fs.readFileSync(fullPath, "utf8");
          const rec = parseOpportunityMarkdown(raw, fullPath, stage);
          this.records.set(rec.frontmatter.id, rec);
          if (rec.frontmatter.hard_key && !this.hardKeyIndex.has(rec.frontmatter.hard_key)) {
            this.hardKeyIndex.set(rec.frontmatter.hard_key, {
              hard_key: rec.frontmatter.hard_key,
              opportunity_id: rec.frontmatter.id,
              provider: rec.frontmatter.provider,
              company_norm: rec.frontmatter.company_norm,
              title_norm: rec.frontmatter.title_norm,
              city: rec.frontmatter.city,
              jd_simhash: rec.frontmatter.jd_simhash,
              archived: stage === "99_archive",
              recorded_at: rec.frontmatter.created_at,
            });
          }
        } catch {
          // Skip unreadable files rather than crashing startup
        }
      }
    }
  }

  get(id: string): OpportunityRecord | undefined {
    return this.records.get(id);
  }

  getByHardKey(hardKey: string): OpportunityRecord | undefined {
    const fp = this.hardKeyIndex.get(hardKey);
    if (!fp) return undefined;
    return this.records.get(fp.opportunity_id);
  }

  listAll(): OpportunityRecord[] {
    return Array.from(this.records.values()).sort((a, b) =>
      b.frontmatter.updated_at.localeCompare(a.frontmatter.updated_at),
    );
  }

  listByStage(stage: Stage): OpportunityRecord[] {
    return this.listAll().filter((r) => r.frontmatter.stage === stage);
  }

  getStageCounts(): Record<Stage, number> {
    const counts: Record<Stage, number> = {
      "01_queue": 0,
      "02_kanban": 0,
      "03_pool": 0,
      "04_dossiers": 0,
      "99_archive": 0,
    };
    for (const rec of this.records.values()) {
      counts[rec.frontmatter.stage] = (counts[rec.frontmatter.stage] ?? 0) + 1;
    }
    return counts;
  }

  getRecentActivity(limit = 80): ActivityEvent[] {
    return this.recentActivity.slice(-limit).reverse();
  }

  getProviderState(): ProviderRuntimeState {
    return this.providerState;
  }

  isCircuitOpen(provider: string): boolean {
    return this.providerState.circuits[provider]?.status === "open";
  }

  openCircuit(provider: string, reason: string, recoveryAction?: string): void {
    this.providerState.circuits[provider] = {
      status: "open",
      reason,
      opened_at: new Date().toISOString(),
      recovery_action: recoveryAction,
    };
    this.flushProviderState();
    this.emitActivity({
      type: "circuit_open",
      provider,
      message: `Circuit breaker OPEN for ${provider}: ${reason}`,
      meta: { recovery_action: recoveryAction },
    });
  }

  resetCircuit(provider: string): void {
    this.providerState.circuits[provider] = { status: "closed" };
    this.flushProviderState();
    this.emitActivity({
      type: "circuit_reset",
      provider,
      message: `Circuit breaker reset for ${provider}`,
    });
  }

  getDailyCount(provider: string, dateKey = new Date().toISOString().slice(0, 10)): number {
    return this.providerState.daily_counts[provider]?.[dateKey] ?? 0;
  }

  incrementDailyCount(
    provider: string,
    delta = 1,
    dateKey = new Date().toISOString().slice(0, 10),
  ): number {
    if (!this.providerState.daily_counts[provider]) {
      this.providerState.daily_counts[provider] = {};
    }
    const next = (this.providerState.daily_counts[provider]![dateKey] ?? 0) + delta;
    this.providerState.daily_counts[provider]![dateKey] = next;
    this.flushProviderState();
    return next;
  }

  recordRuleRun(result: RuleRunResult): void {
    this.providerState.last_run_at[result.rule_id] = result.finished_at;
    this.providerState.last_run_summary[result.rule_id] = result;
    this.flushProviderState();
  }

  isCsvProcessed(filename: string, signature: string): boolean {
    return this.providerState.processed_csv_files[filename] === signature;
  }

  markCsvProcessed(filename: string, signature: string): void {
    this.providerState.processed_csv_files[filename] = signature;
    this.flushProviderState();
  }

  emitActivity(partial: Omit<ActivityEvent, "id" | "ts">): ActivityEvent {
    const ev: ActivityEvent = {
      id: `evt_${shortHash(`${Date.now()}-${Math.random()}`, 8)}`,
      ts: new Date().toISOString(),
      ...partial,
    };
    this.recentActivity.push(ev);
    if (this.recentActivity.length > MAX_IN_MEMORY_ACTIVITY) {
      this.recentActivity = this.recentActivity.slice(-MAX_IN_MEMORY_ACTIVITY);
    }
    fs.appendFileSync(this.paths.activityFile, `${JSON.stringify(ev)}\n`, "utf8");
    this.emit("activity", ev);
    return ev;
  }

  recordDeadletter(
    provider: string,
    ruleId: string,
    payload: unknown,
    errorMessage: string,
  ): string {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const filename = `${ts}_${provider}_${shortHash(errorMessage + Math.random(), 6)}.json`;
    const filePath = path.join(this.paths.deadletterDir, filename);
    atomicWriteSync(
      filePath,
      JSON.stringify(
        {
          recorded_at: new Date().toISOString(),
          provider,
          rule_id: ruleId,
          error: errorMessage,
          payload,
        },
        null,
        2,
      ),
    );
    return filePath;
  }

  /**
   * Ingest a normalized lead from any provider using two-tier deduplication:
   *  1. Hard key: (provider, source_job_id) + 90-day archive suppression.
   *  2. Soft cluster key: (company_norm, title_norm, city) + SimHash <= 6 -> cross-source merge!
   */
  ingestLead(input: RawLeadInput): IngestOutcome {
    const now = new Date().toISOString();
    const aliases = this.config.loadAliases();
    const companyNorm = normalizeCompany(input.company, aliases);
    const titleNorm = normalizeTitle(input.title);
    const cityNorm = normalizeCity(input.city);
    const jdText = (input.description ?? "").trim();
    const jdSimhash = computeSimHash(`${companyNorm} ${titleNorm} ${jdText}`);
    const hardKey = `${input.provider}:${input.source_job_id || shortHash(`${companyNorm}:${titleNorm}:${cityNorm}:${input.url ?? ""}`, 12)}`;
    const clusterKey = `${companyNorm}|${titleNorm}|${cityNorm}`;

    // Update file-backed sightings index (zero SQLite!)
    const sighting = this.touchSighting(clusterKey, input.provider, now);
    const sightingAgeDays = Math.max(
      0,
      Math.floor((Date.now() - new Date(sighting.first_seen_at).getTime()) / 86_400_000),
    );
    const isGhost = sightingAgeDays > GHOST_AGE_DAYS;

    // Tier 1: Hard idempotency & 90-day archive suppression
    const existingFp = this.hardKeyIndex.get(hardKey);
    if (existingFp) {
      if (existingFp.archived && existingFp.suppress_until) {
        if (new Date(existingFp.suppress_until).getTime() > Date.now()) {
          return { action: "suppressed", reason: "90-day archive suppression active" };
        }
      }
      const existingRec = this.records.get(existingFp.opportunity_id);
      if (existingRec) {
        // Refresh last_seen_at, sighting age, Boss metadata, and any unseen conversation turns
        existingRec.frontmatter.last_seen_at = now;
        existingRec.frontmatter.sighting_age_days = sightingAgeDays;
        existingRec.frontmatter.ghost_job = isGhost;
        if (input.hr_active_days !== undefined) {
          existingRec.frontmatter.hr_active_days = input.hr_active_days;
        }
        if (input.boss_meta) {
          existingRec.frontmatter.boss_meta = {
            ...(existingRec.frontmatter.boss_meta ?? {}),
            ...Object.fromEntries(
              Object.entries(input.boss_meta).filter(([, v]) => v !== undefined && v !== ""),
            ),
          };
        }
        if (jdText.length > existingRec.sections.description.length + 40) {
          existingRec.sections.description = jdText;
        }
        if (input.tags?.length) {
          existingRec.frontmatter.tags = Array.from(
            new Set([...existingRec.frontmatter.tags, ...input.tags]),
          );
        }
        this.mergeConversationTurns(existingRec, input.initial_conversation);
        this.saveRecord(existingRec);
        return { action: "deduped", opportunity: existingRec };
      }
    }

    // Tier 2: Soft cross-source clustering across active stages
    const clusterCandidate = this.findSoftClusterMatch(
      clusterKey,
      jdSimhash,
      input.provider,
    );
    if (clusterCandidate) {
      const fm = clusterCandidate.frontmatter;
      if (!fm.providers.includes(input.provider)) {
        fm.providers.push(input.provider);
      }
      if (input.url && input.url !== fm.url && !fm.alternate_urls.includes(input.url)) {
        fm.alternate_urls.push(input.url);
      }
      fm.last_seen_at = now;
      fm.sighting_age_days = sightingAgeDays;
      fm.ghost_job = isGhost;
      fm.updated_at = now;
      if (
        jdText.length > clusterCandidate.sections.description.length + 40
      ) {
        clusterCandidate.sections.description = jdText;
      }
      if (input.url && !clusterCandidate.sections.sources.includes(input.url)) {
        clusterCandidate.sections.sources = `${clusterCandidate.sections.sources}\n- [${input.provider}] ${input.url}`.trim();
      }
      if (input.boss_meta) {
        fm.boss_meta = {
          ...(fm.boss_meta ?? {}),
          ...Object.fromEntries(
            Object.entries(input.boss_meta).filter(([, v]) => v !== undefined && v !== ""),
          ),
        };
      }
      this.mergeConversationTurns(clusterCandidate, input.initial_conversation);
      this.saveRecord(clusterCandidate);
      this.appendFingerprint({
        hard_key: hardKey,
        opportunity_id: fm.id,
        provider: input.provider,
        company_norm: companyNorm,
        title_norm: titleNorm,
        city: cityNorm,
        jd_simhash: jdSimhash,
        archived: fm.stage === "99_archive",
        recorded_at: now,
      });
      this.emitActivity({
        type: "ingest",
        opportunity_id: fm.id,
        provider: input.provider,
        rule_id: input.rule_id,
        message: `Cross-source match merged (${fm.providers.join(" + ")}): ${fm.company} — ${fm.title}`,
      });
      return { action: "cross_merged", opportunity: clusterCandidate };
    }

    // Brand new lead -> create canonical Markdown file in data/01_queue/
    const id = `opp_${shortHash(`${hardKey}:${now}`, 8)}`;
    const salaryBounds = parseSalaryBoundsK(input.salary);
    const extractedEmail =
      input.contact_email ||
      jdText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/)?.[0];
    const frontmatter: OpportunityFrontmatter = {
      id,
      stage: "01_queue",
      status: "raw_lead",
      company: input.company.trim() || "Unknown Company",
      company_norm: companyNorm,
      title: input.title.trim() || "Untitled Role",
      title_norm: titleNorm,
      city: input.city?.trim() || "unspecified",
      salary: input.salary?.trim() || "",
      salary_min_k: salaryBounds.minK,
      salary_max_k: salaryBounds.maxK,
      job_type: input.job_type?.trim() || "",
      url: input.url?.trim() || "",
      alternate_urls: [],
      provider: input.provider,
      providers: [input.provider],
      source_job_id: input.source_job_id,
      hard_key: hardKey,
      cluster_key: clusterKey,
      jd_simhash: jdSimhash,
      rule_id: input.rule_id,
      track: input.track,
      priority: input.priority,
      hr_active_days: input.hr_active_days,
      posted_at: input.posted_at,
      first_seen_at: sighting.first_seen_at,
      last_seen_at: now,
      sighting_age_days: sightingAgeDays,
      ghost_job: isGhost,
      pros: [],
      red_flags: [],
      open_questions: [],
      research_status: "none",
      boss_meta: input.boss_meta,
      contact_email: extractedEmail,
      tags: Array.from(new Set([input.track, ...(input.tags ?? [])])),
      created_at: now,
      updated_at: now,
    };

    const sections: OpportunitySections = {
      description: jdText || "_No description captured._",
      evaluation: "_Pending evaluation._",
      dossier: "_Pending follow-up pool research._",
      conversation: [],
      human_notes: "",
      sources: frontmatter.url ? `- [${input.provider}] ${frontmatter.url}` : "_No URL captured._",
    };

    const filePath = path.join(this.paths.stages["01_queue"], `${id}.md`);
    const record: OpportunityRecord = { frontmatter, sections, filePath, rawMarkdown: "" };
    this.mergeConversationTurns(record, input.initial_conversation);
    const rawMarkdown = serializeOpportunityMarkdown(frontmatter, sections);
    record.rawMarkdown = rawMarkdown;
    atomicWriteSync(filePath, rawMarkdown);
    this.records.set(id, record);
    this.appendFingerprint({
      hard_key: hardKey,
      opportunity_id: id,
      provider: input.provider,
      company_norm: companyNorm,
      title_norm: titleNorm,
      city: cityNorm,
      jd_simhash: jdSimhash,
      archived: false,
      recorded_at: now,
    });
    this.emit("record_changed", record);
    return { action: "ingested", opportunity: record };
  }

  saveRecord(record: OpportunityRecord): OpportunityRecord {
    record.frontmatter.updated_at = new Date().toISOString();
    const targetPath = path.join(
      this.paths.stages[record.frontmatter.stage],
      `${record.frontmatter.id}.md`,
    );
    const rawMarkdown = serializeOpportunityMarkdown(record.frontmatter, record.sections);
    atomicWriteSync(targetPath, rawMarkdown);
    record.filePath = targetPath;
    record.rawMarkdown = rawMarkdown;
    this.records.set(record.frontmatter.id, record);
    this.emit("record_changed", record);
    return record;
  }

  /**
   * Atomically move an opportunity file to another stage directory via temp write + fs.renameSync.
   */
  moveStage(
    id: string,
    targetStage: Stage,
    mutator?: (rec: OpportunityRecord) => void,
  ): OpportunityRecord {
    const rec = this.records.get(id);
    if (!rec) {
      throw new Error(`Opportunity not found: ${id}`);
    }

    const oldPath = rec.filePath;
    const newPath = path.join(this.paths.stages[targetStage], `${id}.md`);
    rec.frontmatter.stage = targetStage;
    rec.frontmatter.updated_at = new Date().toISOString();
    if (mutator) mutator(rec);

    const rawMarkdown = serializeOpportunityMarkdown(rec.frontmatter, rec.sections);
    // Write atomically to destination first, then remove old file if path changed
    atomicWriteSync(newPath, rawMarkdown);
    if (oldPath !== newPath && fs.existsSync(oldPath)) {
      fs.unlinkSync(oldPath);
    }

    rec.filePath = newPath;
    rec.rawMarkdown = rawMarkdown;
    this.records.set(id, rec);
    this.emit("record_changed", rec);
    return rec;
  }

  // ---- High-level human & pipeline state transitions ----

  moveToPool(id: string, actor = "human"): OpportunityRecord {
    const rec = this.moveStage(id, "03_pool", (r) => {
      r.frontmatter.status = "pool_queued";
      r.frontmatter.research_status = "pending";
      r.frontmatter.archive_reason = undefined;
    });
    this.emitActivity({
      type: "triage",
      opportunity_id: id,
      message: `[${actor}] Approved to 03_pool (research queued): ${rec.frontmatter.company} — ${rec.frontmatter.title}`,
    });
    this.emit("pool_queued", rec);
    return rec;
  }

  markWatching(id: string, actor = "human"): OpportunityRecord {
    const rec = this.moveStage(id, "02_kanban", (r) => {
      r.frontmatter.status = "watching";
      r.frontmatter.pool_tier = "target";
    });
    this.emitActivity({
      type: "triage",
      opportunity_id: id,
      message: `[${actor}] 重点暂存: ${rec.frontmatter.company} — ${rec.frontmatter.title}`,
    });
    return rec;
  }

  markPoolTier(id: string, tier: PoolTier, actor = "human"): OpportunityRecord {
    const target = this.records.get(id);
    if (!target) throw new Error(`Opportunity not found: ${id}`);
    target.frontmatter.pool_tier = tier;
    if (target.frontmatter.stage === "02_kanban") {
      if (tier === "target") target.frontmatter.status = "watching";
      else if (target.frontmatter.status === "watching") target.frontmatter.status = "pending_hitl";
    }
    this.saveRecord(target);
    this.emitActivity({
      type: "triage",
      opportunity_id: id,
      message: `[${actor}] 设置候选池分类 [${tier}]: ${target.frontmatter.company} — ${target.frontmatter.title}`,
    });
    return target;
  }

  promoteToKanban(id: string, actor = "human"): OpportunityRecord {
    const rec = this.moveStage(id, "02_kanban", (r) => {
      r.frontmatter.status = "pending_hitl";
      r.frontmatter.archive_reason = undefined;
    });
    this.emitActivity({
      type: "triage",
      opportunity_id: id,
      message: `[${actor}] Promoted to 02_kanban: ${rec.frontmatter.company} — ${rec.frontmatter.title}`,
    });
    return rec;
  }

  dropOpportunity(id: string, reason = "dropped_by_human", actor = "human"): OpportunityRecord {
    const rec = this.moveStage(id, "99_archive", (r) => {
      r.frontmatter.status = "archived";
      r.frontmatter.archive_reason = reason;
    });
    const suppressUntil = new Date(Date.now() + SUPPRESS_DAYS * 86_400_000).toISOString();
    this.appendFingerprint({
      hard_key: rec.frontmatter.hard_key,
      opportunity_id: id,
      provider: rec.frontmatter.provider,
      company_norm: rec.frontmatter.company_norm,
      title_norm: rec.frontmatter.title_norm,
      city: normalizeCity(rec.frontmatter.city),
      jd_simhash: rec.frontmatter.jd_simhash,
      archived: true,
      suppress_until: suppressUntil,
      recorded_at: new Date().toISOString(),
    });
    this.emitActivity({
      type: "triage",
      opportunity_id: id,
      message: `[${actor}] Archived (${reason}): ${rec.frontmatter.company} — ${rec.frontmatter.title}`,
    });
    return rec;
  }

  /**
   * "不考虑" action: archive with 90-day suppression AND record auto-filter pattern
   * in data/index/reject_rules.json so similar/repeated leads are filtered out automatically.
   */
  rejectOpportunity(
    id: string,
    opts?: { blockCompany?: boolean; protectCompany?: boolean; reason?: string; actor?: string },
  ): OpportunityRecord {
    const target = this.records.get(id);
    if (!target) throw new Error(`Opportunity not found: ${id}`);

    const { company_norm, title_norm } = target.frontmatter;
    const key = `${company_norm}|${title_norm}`;
    const prev = this.rejectPatterns.get(key);
    const nextCompanyCount = (this.companyRejectCounts.get(company_norm) ?? 0) + 1;
    this.companyRejectCounts.set(company_norm, nextCompanyCount);

    // Protect target/priority companies from accidental 3-strike auto-blocking
    // unless the user explicitly clicked "屏蔽公司" (`blockCompany: true`).
    const isProtected = Boolean(opts?.protectCompany) && !opts?.blockCompany;
    const autoBlockCompany = Boolean(opts?.blockCompany) || (!isProtected && nextCompanyCount >= 3);
    this.rejectPatterns.set(key, {
      company_norm,
      title_norm,
      rejected_count: (prev?.rejected_count ?? 0) + 1,
      last_rejected_at: new Date().toISOString(),
      auto_block_company: autoBlockCompany,
    });
    this.flushRejectRules();

    if (autoBlockCompany) {
      this.config.addMutedCompany(company_norm);
    }

    const reason =
      opts?.reason ??
      (autoBlockCompany
        ? `not_interested:auto_block_company(${company_norm})`
        : isProtected
          ? "not_interested:single_role_only(target_company_protected)"
          : "not_interested:auto_filter_pattern");

    return this.dropOpportunity(id, reason, opts?.actor ?? "human");
  }

  matchesRejectedPattern(companyNorm: string, titleNorm: string): string | undefined {
    const exact = this.rejectPatterns.get(`${companyNorm}|${titleNorm}`);
    if (exact) {
      return `auto_filter:previously_rejected(${companyNorm}/${titleNorm})`;
    }
    if ((this.companyRejectCounts.get(companyNorm) ?? 0) >= 3) {
      return `auto_filter:company_rejected_3x(${companyNorm})`;
    }
    return undefined;
  }

  getRejectRules(): RejectPatternEntry[] {
    return Array.from(this.rejectPatterns.values()).sort((a, b) =>
      b.last_rejected_at.localeCompare(a.last_rejected_at),
    );
  }

  appendConversationMessage(
    id: string,
    msg: Omit<ConversationMessage, "id" | "ts"> & { ts?: string },
  ): { record: OpportunityRecord; message: ConversationMessage } {
    const rec = this.records.get(id);
    if (!rec) throw new Error(`Opportunity not found: ${id}`);

    const created: ConversationMessage = {
      id: `msg_${shortHash(`${id}:${Date.now()}:${Math.random()}`, 8)}`,
      role: msg.role,
      channel: msg.channel,
      content: msg.content.trim(),
      ts: msg.ts ?? new Date().toISOString(),
      ...(msg.image_url ? { image_url: msg.image_url } : {}),
      ...(msg.image_path ? { image_path: msg.image_path } : {}),
      ...(msg.delivery ? { delivery: msg.delivery } : {}),
      ...(msg.delivery_error ? { delivery_error: msg.delivery_error } : {}),
    };
    rec.sections.conversation = [...(rec.sections.conversation ?? []), created];
    this.saveRecord(rec);
    this.emitActivity({
      type: "triage",
      opportunity_id: id,
      message: `[${created.channel}/${created.role}] ${rec.frontmatter.company}: ${created.content.slice(0, 72)}`,
    });
    return { record: rec, message: created };
  }

  updateConversationMessageDelivery(
    id: string,
    msgId: string,
    delivery: "pending" | "delivered" | "failed",
    error?: string,
  ): OpportunityRecord | undefined {
    const rec = this.records.get(id);
    if (!rec) return undefined;
    let changed = false;
    rec.sections.conversation = (rec.sections.conversation ?? []).map((m) => {
      if (m.id !== msgId) return m;
      changed = true;
      const updated: ConversationMessage = { ...m, delivery };
      if (error) updated.delivery_error = error;
      else delete updated.delivery_error;
      return updated;
    });
    if (changed) {
      this.saveRecord(rec);
    }
    return rec;
  }

  muteCompany(id: string, actor = "human"): OpportunityRecord {
    const target = this.records.get(id);
    if (!target) throw new Error(`Opportunity not found: ${id}`);
    this.config.addMutedCompany(target.frontmatter.company_norm);
    const archived = this.dropOpportunity(id, `company_muted:${target.frontmatter.company_norm}`, actor);
    this.emitActivity({
      type: "config",
      opportunity_id: id,
      message: `[${actor}] Muted company "${target.frontmatter.company_norm}" in config/blocklist.yml`,
    });
    return archived;
  }

  restoreOpportunity(id: string, targetStage: Stage = "02_kanban", actor = "human"): OpportunityRecord {
    const rec = this.moveStage(id, targetStage, (r) => {
      r.frontmatter.status = targetStage === "03_pool" ? "pool_queued" : "pending_hitl";
      if (targetStage === "03_pool") {
        r.frontmatter.research_status = "pending";
      }
      r.frontmatter.archive_reason = undefined;
    });
    this.appendFingerprint({
      hard_key: rec.frontmatter.hard_key,
      opportunity_id: id,
      provider: rec.frontmatter.provider,
      company_norm: rec.frontmatter.company_norm,
      title_norm: rec.frontmatter.title_norm,
      city: normalizeCity(rec.frontmatter.city),
      jd_simhash: rec.frontmatter.jd_simhash,
      archived: false,
      recorded_at: new Date().toISOString(),
    });
    this.emitActivity({
      type: "triage",
      opportunity_id: id,
      message: `[${actor}] Restored to ${targetStage}: ${rec.frontmatter.company} — ${rec.frontmatter.title}`,
    });
    if (targetStage === "03_pool") {
      this.emit("pool_queued", rec);
    }
    return rec;
  }

  updateHumanNotes(
    id: string,
    patch: {
      human_notes?: string;
      tags?: string[];
      priority?: OpportunityFrontmatter["priority"];
    },
  ): OpportunityRecord {
    const rec = this.records.get(id);
    if (!rec) throw new Error(`Opportunity not found: ${id}`);
    if (patch.human_notes !== undefined) {
      rec.sections.human_notes = patch.human_notes;
    }
    if (patch.tags !== undefined) {
      rec.frontmatter.tags = Array.from(
        new Set(patch.tags.map((t) => t.trim()).filter(Boolean)),
      );
    }
    if (patch.priority !== undefined) {
      rec.frontmatter.priority = patch.priority;
    }
    this.saveRecord(rec);
    this.emitActivity({
      type: "triage",
      opportunity_id: id,
      message: `Updated human notes/tags for ${rec.frontmatter.company} — ${rec.frontmatter.title}`,
    });
    return rec;
  }

  // ---- Internal file index persistence ----

  private mergeConversationTurns(
    rec: OpportunityRecord,
    turns?: Array<Omit<ConversationMessage, "id" | "ts"> & { ts?: string }>,
  ): number {
    if (!turns || turns.length === 0) return 0;
    const existing = rec.sections.conversation ?? [];
    const seen = new Set(existing.map((m) => `${m.role}:${m.content.trim()}`));
    let added = 0;
    for (const t of turns) {
      const content = t.content.trim();
      if (!content) continue;
      const key = `${t.role}:${content}`;
      if (seen.has(key)) continue;
      seen.add(key);
      existing.push({
        id: `msg_${shortHash(`${rec.frontmatter.id}:${added}:${content}`, 8)}`,
        role: t.role,
        channel: t.channel,
        content,
        ts: t.ts ?? new Date().toISOString(),
      });
      added += 1;
    }
    rec.sections.conversation = existing;
    return added;
  }

  private findSoftClusterMatch(
    clusterKey: string,
    jdSimhash: string,
    incomingProvider: ProviderType,
  ): OpportunityRecord | undefined {
    for (const rec of this.records.values()) {
      if (rec.frontmatter.stage === "99_archive") continue;
      if (rec.frontmatter.cluster_key !== clusterKey) continue;
      if (rec.frontmatter.providers.includes(incomingProvider)) continue;
      const dist = simHashHammingDistance(rec.frontmatter.jd_simhash, jdSimhash);
      if (dist <= SIMHASH_CLUSTER_MAX_DIST) {
        return rec;
      }
    }
    return undefined;
  }

  private appendFingerprint(entry: FingerprintEntry): void {
    this.hardKeyIndex.set(entry.hard_key, entry);
    fs.appendFileSync(this.paths.fingerprintsFile, `${JSON.stringify(entry)}\n`, "utf8");
  }

  private touchSighting(key: string, provider: ProviderType, now: string): SightingEntry {
    const existing = this.sightings.get(key);
    if (existing) {
      existing.last_seen_at = now;
      existing.seen_count += 1;
      if (!existing.providers.includes(provider)) {
        existing.providers.push(provider);
      }
      this.flushSightings();
      return existing;
    }
    const created: SightingEntry = {
      key,
      first_seen_at: now,
      last_seen_at: now,
      seen_count: 1,
      providers: [provider],
    };
    this.sightings.set(key, created);
    this.flushSightings();
    return created;
  }

  private flushSightings(): void {
    const obj: Record<string, SightingEntry> = {};
    for (const [k, v] of this.sightings.entries()) {
      obj[k] = v;
    }
    atomicWriteSync(this.paths.sightingsFile, JSON.stringify(obj, null, 2));
  }

  private flushRejectRules(): void {
    const arr = Array.from(this.rejectPatterns.values());
    atomicWriteSync(this.paths.rejectRulesFile, JSON.stringify(arr, null, 2));
  }

  private flushProviderState(): void {
    atomicWriteSync(this.paths.providerStateFile, JSON.stringify(this.providerState, null, 2));
  }
}
