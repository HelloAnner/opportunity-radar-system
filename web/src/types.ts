export type Stage =
  | "01_queue"
  | "02_kanban"
  | "03_pool"
  | "04_dossiers"
  | "99_archive";

export type ProviderType =
  | "hiring_radar"
  | "boss_ego_lite"
  | "boss_agent_cli" // legacy alias for existing cards
  | "freelance_feeds"
  | "upwork_ego_lite"
  | "csv_import"
  | "url_watch"
  | "manual";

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

export interface ResumeAttachmentInfo {
  filename: string;
  path: string;
  size_bytes: number;
  kind: "pdf" | "docx" | "md" | "other";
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

export interface OpportunityItem {
  id: string;
  stage: Stage;
  status: string;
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
  job_type: string;
  job_type_en?: string;
  url: string;
  alternate_urls: string[];
  provider: ProviderType;
  providers: ProviderType[];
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
  research_status: "none" | "pending" | "running" | "done" | "failed";
  research_budget_used?: ResearchBudgetUsed;
  company_intel?: CompanyIntel;
  pool_tier?: PoolTier;
  tags: string[];
  boss_meta?: BossMeta;
  contact_email?: string;
  email_sent_at?: string;
  archive_reason?: string;
  created_at: string;
  updated_at: string;
  sections: OpportunitySections;
  filePath: string;
  rawMarkdown?: string;
}

export interface ActivityEvent {
  id: string;
  ts: string;
  type: string;
  message: string;
  opportunity_id?: string;
  provider?: string;
  rule_id?: string;
}

export interface ProviderPackageStatus {
  spec: {
    id: string;
    name: string;
    description: string;
    repo_url: string;
    install_type: string;
    install_dir: string;
    provider_type: string;
  };
  installed: boolean;
  healthy: boolean;
  version_or_detail: string;
  install_path: string;
  auth_status?: "ready" | "auth_required" | "not_applicable";
  auth_hint?: string;
}

export interface RuleSummary {
  id: string;
  name: string;
  track: string;
  enabled: boolean;
  schedule: string;
  priority: string;
  source_mode?: "search" | "chat_inbox";
  [key: string]: unknown;
}

export interface StateSnapshot {
  counts: Record<Stage, number>;
  opportunities: OpportunityItem[];
  providers_config: {
    hiring_radar: { enabled: boolean; rules: RuleSummary[] };
    boss_ego_lite: {
      enabled: boolean;
      ego_binary: string;
      global_limits: {
        max_details_per_day: number;
        jitter_sec: [number, number];
        scroll_steps?: number;
        read_only: boolean;
        quit_app_after_task?: boolean;
      };
      rules: RuleSummary[];
    };
    csv_import: { enabled: boolean; watch_dir: string; rules: RuleSummary[] };
    url_watch: { enabled: boolean; rules: RuleSummary[] };
    freelance_feeds?: { enabled: boolean; rules: RuleSummary[] };
    upwork_ego_lite?: {
      enabled: boolean;
      ego_binary: string;
      global_limits: {
        jitter_sec: [number, number];
        scroll_steps?: number;
        quit_app_after_task?: boolean;
      };
      rules: RuleSummary[];
    };
  };
  provider_state: {
    circuits: Record<string, { status: "closed" | "open"; reason?: string; opened_at?: string; recovery_action?: string }>;
    daily_counts: Record<string, Record<string, number>>;
    last_run_at: Record<string, string>;
    last_run_summary: Record<
      string,
      {
        provider: string;
        rule_id: string;
        fetched: number;
        ingested: number;
        deduped: number;
        cross_merged: number;
        error?: string;
        finished_at: string;
      }
    >;
  };
  reject_rules_count?: number;
  activity: ActivityEvent[];
  runtime: {
    data_dir: string;
    storage_mode: string;
    llm_mode: string;
    llm_base_url?: string | null;
    llm_model?: string | null;
    llm_embedding_model?: string | null;
    telegram_enabled: boolean;
    smtp_configured?: boolean;
    research_queue?: { queued: number; running: number; active_ids: string[] };
    company_cache_stats?: {
      companies_cached: number;
      total_searches_executed: number;
      total_cache_hits_saved: number;
      ttl_days: number;
      companies_dir: string;
    };
    pool_dir?: string;
    resume_attachments?: ResumeAttachmentInfo[];
  };
}
