import { z } from "zod";

export const STAGES = [
  "01_queue",
  "02_kanban",
  "03_pool",
  "04_dossiers",
  "99_archive",
] as const;

export type Stage = (typeof STAGES)[number];

export type ProviderType =
  | "hiring_radar"
  | "boss_ego_lite"
  | "boss_agent_cli" // legacy alias preserved for existing cards on disk
  | "freelance_feeds"
  | "upwork_ego_lite"
  | "csv_import"
  | "url_watch"
  | "manual";

export type OpportunityStatus =
  | "raw_lead"
  | "pending_hitl"
  | "watching"
  | "pool_queued"
  | "researching"
  | "dossier_ok"
  | "archived";

export type ResearchStatus = "none" | "pending" | "running" | "done" | "failed";

export type PoolTier = "target" | "warmup" | "normal" | "avoid";

export interface ResearchBudgetUsed {
  searches: number;
  latency_sec: number;
  citations: number;
  search_backend: string;
  synthesizer: string;
}

export interface CompanyIntel {
  resolved_company?: string;
  nature_tag?: string;
  nature?: string;
  status_tag?: string;
  status?: string;
  reputation_tag?: string;
  reputation?: string;
  trend_tag?: string;
  future_trend?: string;
  summary?: string;
  evaluated_at?: string;
  search_mode?: "dashscope_web_search" | "external_search";
  cache_key?: string;
  cache_file?: string;
  cache_hit?: boolean;
  suggested_tier?: PoolTier;
  tier_reason?: string;
}

export interface OpportunityFrontmatter {
  id: string;
  stage: Stage;
  status: OpportunityStatus;
  company: string;
  company_en?: string;
  company_norm: string;
  title: string;
  title_en?: string;
  title_norm: string;
  city: string;
  city_en?: string;
  salary: string;
  salary_en?: string;
  salary_min_k?: number;
  salary_max_k?: number;
  job_type: string;
  job_type_en?: string;
  url: string;
  alternate_urls: string[];
  provider: ProviderType;
  providers: ProviderType[];
  source_job_id: string;
  hard_key: string;
  cluster_key: string;
  jd_simhash: string;
  rule_id: string;
  track: string;
  priority: "high" | "normal" | "low" | "watchlist_override";
  hr_active_days?: number;
  posted_at?: string;
  first_seen_at: string;
  last_seen_at: string;
  sighting_age_days: number;
  ghost_job: boolean;
  fit_score?: number;
  scorer_mode?: "llm" | "heuristic_fallback";
  pros: string[];
  red_flags: string[];
  open_questions: string[];
  triage_summary?: string;
  research_status: ResearchStatus;
  research_budget_used?: ResearchBudgetUsed;
  company_intel?: CompanyIntel;
  pool_tier?: PoolTier;
  tg_msg_id?: number;
  boss_meta?: BossMeta;
  contact_email?: string;
  email_sent_at?: string;
  tags: string[];
  archive_reason?: string;
  created_at: string;
  updated_at: string;
}

export interface BossMeta {
  source_kind?: "job_search" | "chat_inbox";
  job_id?: string;
  security_id?: string;
  lid?: string;
  friend_uid?: string;
  boss_name?: string;
  boss_title?: string;
  boss_title_en?: string;
  unread_count?: number;
  awaiting_reply?: boolean;
  initiated_by?: string;
  initiated_by_en?: string;
  last_msg?: string;
  last_time?: string;
  greeted?: boolean;
  applied?: boolean;
  wechat_requested?: boolean;
  can_send_resume?: boolean;
  can_exchange_wechat?: boolean;
  resume_disabled_reason?: string;
  wechat_disabled_reason?: string;
}

export interface ConversationMessage {
  id: string;
  role: "me" | "recruiter" | "assistant" | "system";
  channel: "boss" | "web" | "telegram" | "research" | "email";
  content: string;
  ts: string;
  image_url?: string;
  image_path?: string;
  delivery?: "pending" | "delivered" | "failed";
  delivery_error?: string;
}

export interface OpportunitySections {
  description: string;
  evaluation: string;
  dossier: string;
  conversation: ConversationMessage[];
  human_notes: string;
  sources: string;
}

export interface RejectPatternEntry {
  company_norm: string;
  title_norm: string;
  rejected_count: number;
  last_rejected_at: string;
  auto_block_company: boolean;
}

export interface OpportunityRecord {
  frontmatter: OpportunityFrontmatter;
  sections: OpportunitySections;
  filePath: string;
  rawMarkdown: string;
}

export interface RawLeadInput {
  provider: ProviderType;
  rule_id: string;
  track: string;
  priority: "high" | "normal" | "low" | "watchlist_override";
  source_job_id: string;
  company: string;
  title: string;
  city?: string;
  salary?: string;
  job_type?: string;
  url?: string;
  description?: string;
  hr_active_days?: number;
  posted_at?: string;
  tags?: string[];
  boss_meta?: BossMeta;
  contact_email?: string;
  initial_conversation?: Array<Omit<ConversationMessage, "id" | "ts"> & { ts?: string }>;
  raw_meta?: Record<string, unknown>;
}

export interface FingerprintEntry {
  hard_key: string;
  opportunity_id: string;
  provider: ProviderType;
  company_norm: string;
  title_norm: string;
  city: string;
  jd_simhash: string;
  archived: boolean;
  suppress_until?: string;
  recorded_at: string;
}

export interface SightingEntry {
  key: string;
  first_seen_at: string;
  last_seen_at: string;
  seen_count: number;
  providers: ProviderType[];
}

export interface ProviderCircuitState {
  status: "closed" | "open";
  reason?: string;
  opened_at?: string;
  recovery_action?: string;
}

export interface ProviderRuntimeState {
  circuits: Record<string, ProviderCircuitState>;
  daily_counts: Record<string, Record<string, number>>; // provider -> YYYY-MM-DD -> count
  processed_csv_files: Record<string, string>; // filename -> mtime/hash
  last_run_at: Record<string, string>; // rule_id -> ISO timestamp
  last_run_summary: Record<string, RuleRunResult>;
}

export interface RuleRunResult {
  provider: ProviderType;
  rule_id: string;
  started_at: string;
  finished_at: string;
  fetched: number;
  ingested: number;
  deduped: number;
  cross_merged: number;
  deadlettered: number;
  circuit_tripped?: boolean;
  error?: string;
}

export interface ActivityEvent {
  id: string;
  ts: string;
  type:
    | "ingest"
    | "filter"
    | "score"
    | "triage"
    | "research_start"
    | "research_done"
    | "research_error"
    | "provider_install"
    | "circuit_open"
    | "circuit_reset"
    | "telegram"
    | "config"
    | "system";
  message: string;
  opportunity_id?: string;
  provider?: string;
  rule_id?: string;
  meta?: Record<string, unknown>;
}

export const HardFilterSchema = z
  .object({
    min_salary_k: z.number().optional(),
    min_hourly_usd: z.number().optional(),
    min_fixed_usd: z.number().optional(),
    min_hourly_rmb: z.number().optional(),
    min_fixed_rmb: z.number().optional(),
    allow_undisclosed_budget: z.boolean().optional(),
    max_posting_age_days: z.number().optional(),
    max_hr_active_days: z.number().optional(),
    block_agencies: z.boolean().optional(),
    exclude_types: z.array(z.string()).optional(),
    required_keywords: z.array(z.string()).optional(),
  })
  .optional();

export type HardFilterConfig = z.infer<typeof HardFilterSchema>;

export const HiringRadarRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  track: z.string().default("active_job_search"),
  enabled: z.boolean().default(true),
  schedule: z.string().default("0 */6 * * *"),
  mode: z.enum(["local", "company", "board", "ats"]),
  targets: z.array(z.string()).optional(),
  company: z.string().optional(),
  ats_kind: z.string().optional(),
  ats_slug: z.string().optional(),
  board: z.string().optional(),
  country: z.string().optional(),
  keywords: z.array(z.string()).optional(),
  recent_days: z.number().optional(),
  no_agency: z.boolean().optional(),
  max_items: z.number().default(25),
  hard_filter: HardFilterSchema,
  priority: z
    .enum(["high", "normal", "low", "watchlist_override"])
    .default("normal"),
});

export type HiringRadarRule = z.infer<typeof HiringRadarRuleSchema>;

export const BossChatFilterSchema = z.object({
  unread_only: z.boolean().default(true),
  awaiting_reply: z.boolean().optional(),
  initiated_by: z.enum(["all", "boss", "me"]).default("all"),
  days: z.number().optional(),
  sync_history: z.boolean().default(true),
  max_history_sync: z.number().default(12),
});

export type BossChatFilter = z.infer<typeof BossChatFilterSchema>;

export const BossRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  track: z.string().default("active_job_search"),
  enabled: z.boolean().default(true),
  schedule: z.string().default("0 10,16 * * 1-5"),
  source_mode: z.enum(["search", "chat_inbox"]).default("search"),
  query: z.string().default(""),
  city: z.string().optional(),
  salary: z.string().optional(),
  experience: z.string().optional(),
  education: z.string().optional(),
  welfare: z.string().optional(),
  active: z.string().optional(),
  job_type: z.enum(["all", "full_time", "part_time"]).optional(),
  url: z.string().optional(),
  max_pages: z.number().default(2),
  max_items: z.number().default(20),
  chat_filter: BossChatFilterSchema.optional(),
  hard_filter: HardFilterSchema,
  priority: z
    .enum(["high", "normal", "low", "watchlist_override"])
    .default("normal"),
});

export type BossRule = z.infer<typeof BossRuleSchema>;

export const CsvRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  track: z.string().default("active_job_search"),
  enabled: z.boolean().default(true),
  schedule: z.string().default("*/30 * * * *"),
  column_map: z.record(z.string(), z.array(z.string())),
  hard_filter: HardFilterSchema,
  priority: z
    .enum(["high", "normal", "low", "watchlist_override"])
    .default("high"),
});

export type CsvRule = z.infer<typeof CsvRuleSchema>;

export const UrlWatchRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  track: z.string().default("strategic_company_watch"),
  enabled: z.boolean().default(true),
  schedule: z.string().default("0 9 * * *"),
  urls: z.array(z.string().url()),
  keywords: z.array(z.string()).optional(),
  max_items: z.number().default(15),
  hard_filter: HardFilterSchema,
  priority: z
    .enum(["high", "normal", "low", "watchlist_override"])
    .default("normal"),
});

export type UrlWatchRule = z.infer<typeof UrlWatchRuleSchema>;

export const FreelanceFeedRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  track: z.string().default("side_hustle_global"),
  enabled: z.boolean().default(true),
  schedule: z.string().default("0 */4 * * *"),
  source: z.enum(["hn_freelance", "github_bounties", "remote_boards", "v2ex", "eleduck"]),
  keywords: z.array(z.string()).optional(),
  exclude_keywords: z.array(z.string()).optional(),
  nodes: z.array(z.string()).optional(),
  languages: z.array(z.string()).optional(),
  recent_days: z.number().default(30),
  max_items: z.number().default(15),
  hard_filter: HardFilterSchema,
  priority: z
    .enum(["high", "normal", "low", "watchlist_override"])
    .default("high"),
});

export type FreelanceFeedRule = z.infer<typeof FreelanceFeedRuleSchema>;

export const UpworkRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  track: z.string().default("side_hustle_global"),
  enabled: z.boolean().default(true),
  schedule: z.string().default("0 */4 * * *"),
  query: z.string().default("AI Agent automation"),
  url: z.string().optional(),
  contract_type: z.enum(["all", "hourly", "fixed"]).default("all"),
  min_hourly_usd: z.number().optional(),
  min_fixed_usd: z.number().optional(),
  max_items: z.number().default(15),
  hard_filter: HardFilterSchema,
  priority: z
    .enum(["high", "normal", "low", "watchlist_override"])
    .default("high"),
});

export type UpworkRule = z.infer<typeof UpworkRuleSchema>;

export const ProvidersConfigSchema = z.object({
  providers: z.object({
    hiring_radar: z
      .object({
        enabled: z.boolean().default(true),
        rules: z.array(HiringRadarRuleSchema).default([]),
      })
      .default({ enabled: true, rules: [] }),
    boss_ego_lite: z
      .object({
        enabled: z.boolean().default(true),
        ego_binary: z.string().default("ego-browser"),
        global_limits: z
          .object({
            max_details_per_day: z.number().default(20),
            jitter_sec: z.tuple([z.number(), z.number()]).default([10, 20]),
            scroll_steps: z.number().default(4),
            read_only: z.boolean().default(true),
            quit_app_after_task: z.boolean().default(true),
          })
          .default({
            max_details_per_day: 20,
            jitter_sec: [10, 20],
            scroll_steps: 4,
            read_only: true,
            quit_app_after_task: true,
          }),
        rules: z.array(BossRuleSchema).default([]),
      })
      .default({
        enabled: true,
        ego_binary: "ego-browser",
        global_limits: {
          max_details_per_day: 20,
          jitter_sec: [10, 20],
          scroll_steps: 4,
          read_only: true,
          quit_app_after_task: true,
        },
        rules: [],
      }),
    csv_import: z
      .object({
        enabled: z.boolean().default(true),
        watch_dir: z.string().default("data/inputs/csv"),
        rules: z.array(CsvRuleSchema).default([]),
      })
      .default({ enabled: true, watch_dir: "data/inputs/csv", rules: [] }),
    url_watch: z
      .object({
        enabled: z.boolean().default(true),
        rules: z.array(UrlWatchRuleSchema).default([]),
      })
      .default({ enabled: true, rules: [] }),
    freelance_feeds: z
      .object({
        enabled: z.boolean().default(true),
        rules: z.array(FreelanceFeedRuleSchema).default([]),
      })
      .default({ enabled: true, rules: [] }),
    upwork_ego_lite: z
      .object({
        enabled: z.boolean().default(true),
        ego_binary: z.string().default("ego-browser"),
        global_limits: z
          .object({
            jitter_sec: z.tuple([z.number(), z.number()]).default([8, 16]),
            scroll_steps: z.number().default(3),
            quit_app_after_task: z.boolean().default(false),
          })
          .default({
            jitter_sec: [8, 16],
            scroll_steps: 3,
            quit_app_after_task: false,
          }),
        rules: z.array(UpworkRuleSchema).default([]),
      })
      .default({
        enabled: true,
        ego_binary: "ego-browser",
        global_limits: {
          jitter_sec: [8, 16],
          scroll_steps: 3,
          quit_app_after_task: false,
        },
        rules: [],
      }),
  }),
});

export type ProvidersConfig = z.infer<typeof ProvidersConfigSchema>;

export const ProviderPackageSpecSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  repo_url: z.string().url(),
  install_type: z.enum(["git_uv_requirements", "git_uv_sync", "git_npm", "git_only"]),
  install_dir: z.string().min(1),
  entrypoint: z.string().optional(),
  script_path: z.string().optional(),
  requirements_file: z.string().optional(),
  post_install_cmd: z.array(z.string()).optional(),
  health_cmd: z.array(z.string()).optional(),
  provider_type: z.string().default("custom"),
});

export type ProviderPackageSpec = z.infer<typeof ProviderPackageSpecSchema>;

export const ProviderPackagesFileSchema = z.object({
  packages: z.array(ProviderPackageSpecSchema).default([]),
});

export interface RubricConfig {
  kanban_threshold: number;
  base_score: number;
  positive_signals: Array<{ keyword: string; weight: number; label: string }>;
  negative_signals: Array<{ keyword: string; weight: number; label: string }>;
  bonuses: {
    cross_source_match: number;
    fresh_posting_under_7d: number;
    high_priority_rule: number;
  };
}

export interface BlocklistConfig {
  muted_companies: string[];
  agency_keywords: string[];
  title_exclude_keywords: string[];
}

export interface CompanyAliasesConfig {
  aliases: Record<string, string[]>;
}
