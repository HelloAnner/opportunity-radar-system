import type {
  OpportunityItem,
  ProviderPackageStatus,
  ProviderType,
  ResumeAttachmentInfo,
  Stage,
  StateSnapshot,
} from "./types";

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export const api = {
  getState: () => req<StateSnapshot>("/api/state"),
  getOpportunity: (id: string) => req<OpportunityItem>(`/api/opportunities/${encodeURIComponent(id)}`),
  doAction: (
    id: string,
    action: "pool" | "watch" | "set_tier" | "drop" | "reject" | "mute_company" | "restore" | "rerun_research" | "promote_kanban",
    extra?: {
      target_stage?: Stage;
      reason?: string;
      block_company?: boolean;
      sync_research?: boolean;
      tier?: "target" | "warmup" | "normal" | "avoid";
      apply_to_company?: boolean;
    },
  ) =>
    req<{ opportunity: OpportunityItem; counts: Record<Stage, number> }>(
      `/api/opportunities/${encodeURIComponent(id)}/action`,
      { method: "POST", body: JSON.stringify({ action, ...extra }) },
    ),
  sendMessage: (
    id: string,
    payload: {
      content: string;
      role?: "me" | "recruiter" | "assistant" | "system";
      channel?: "boss" | "web" | "telegram" | "research" | "email";
      ask_ai?: boolean;
      auto_promote?: boolean;
    },
  ) =>
    req<{ opportunity: OpportunityItem; counts: Record<Stage, number> }>(
      `/api/opportunities/${encodeURIComponent(id)}/messages`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  bossAction: (
    id: string,
    action: "greet" | "send_message" | "send_image" | "send_resume" | "exchange_wechat" | "sync_chat",
    message?: string,
    async = true,
    retryMessageId?: string,
  ) =>
    req<{ ok: boolean; queued?: boolean; message_id?: string; message: string; opportunity: OpportunityItem; counts: Record<Stage, number> }>(
      `/api/opportunities/${encodeURIComponent(id)}/boss-action`,
      { method: "POST", body: JSON.stringify({ action, message, async, ...(retryMessageId ? { retry_message_id: retryMessageId } : {}) }) },
    ),
  sendImage: (id: string, filename: string, content_base64: string) =>
    req<{ ok: boolean; queued?: boolean; message_id?: string; image_url: string; opportunity: OpportunityItem; counts: Record<Stage, number> }>(
      `/api/opportunities/${encodeURIComponent(id)}/send-image`,
      { method: "POST", body: JSON.stringify({ filename, content_base64 }) },
    ),
  draftReply: (id: string, instruction?: string) =>
    req<{ draft: string }>(`/api/opportunities/${encodeURIComponent(id)}/draft-reply`, {
      method: "POST",
      body: JSON.stringify({ instruction }),
    }),
  draftEmail: (id: string, instruction?: string) =>
    req<{ to: string; subject: string; body: string; attachment?: ResumeAttachmentInfo }>(
      `/api/opportunities/${encodeURIComponent(id)}/email/draft`,
      { method: "POST", body: JSON.stringify({ instruction }) },
    ),
  sendEmail: (id: string, payload: { to: string; subject: string; body: string }) =>
    req<{
      mode: "smtp" | "outbox_eml";
      outbox_file: string;
      attachment_name?: string;
      message: string;
      opportunity: OpportunityItem;
      counts: Record<Stage, number>;
    }>(`/api/opportunities/${encodeURIComponent(id)}/email/send`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  uploadResume: (filename: string, content_base64: string) =>
    req<{ ok: boolean; filename: string; files: ResumeAttachmentInfo[] }>(
      "/api/profile/upload-resume",
      { method: "POST", body: JSON.stringify({ filename, content_base64 }) },
    ),
  triggerResearch: (id: string, sync = false, inPlace = false, force = false) =>
    req<{ opportunity: OpportunityItem; counts: Record<Stage, number> }>(
      `/api/opportunities/${encodeURIComponent(id)}/research`,
      { method: "POST", body: JSON.stringify({ sync, in_place: inPlace, force }) },
    ),
  refreshBossJd: (id: string, force = false) =>
    req<{ ok: boolean; updated: boolean; message: string; opportunity?: OpportunityItem }>(
      `/api/opportunities/${encodeURIComponent(id)}/refresh-jd`,
      { method: "POST", body: JSON.stringify({ force }) },
    ),
  backfillResearch: (opts?: { source_kind?: string; limit?: number; force?: boolean }) =>
    req<{ ok: boolean; queued_count: number; queued_ids: string[] }>(
      "/api/pipeline/backfill-research",
      { method: "POST", body: JSON.stringify(opts ?? {}) },
    ),
  saveNotes: (
    id: string,
    patch: { human_notes?: string; tags?: string[]; priority?: OpportunityItem["priority"] },
  ) =>
    req<{ opportunity: OpportunityItem }>(`/api/opportunities/${encodeURIComponent(id)}/notes`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  addManual: (payload: {
    company: string;
    title: string;
    city?: string;
    salary?: string;
    url?: string;
    description?: string;
    track?: string;
    priority?: string;
    tags?: string[];
  }) =>
    req<{ outcome: unknown; opportunity?: OpportunityItem }>("/api/opportunities/manual", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  importCsv: (filename: string, csv_text: string) =>
    req<{ filename: string; ruleResults: unknown[]; queueReport: unknown }>("/api/opportunities/import-csv", {
      method: "POST",
      body: JSON.stringify({ filename, csv_text }),
    }),
  runProviders: (opts?: { provider?: ProviderType; rule_id?: string; evaluate_queue?: boolean; async?: boolean }) =>
    req<{ ruleResults: unknown[]; queueReport: unknown; counts: Record<Stage, number> }>(
      "/api/providers/run",
      { method: "POST", body: JSON.stringify(opts ?? {}) },
    ),
  processQueue: () => req<{ report: unknown; counts: Record<Stage, number> }>("/api/pipeline/process-queue", { method: "POST", body: "{}" }),
  processPool: () => req<{ completed: number; counts: Record<Stage, number> }>("/api/pipeline/process-pool", { method: "POST", body: "{}" }),
  getBossStatus: () =>
    req<{
      provider: string;
      runtime: { available: boolean; binary: string; version: string; error?: string };
      circuit: { status: "closed" | "open"; reason?: string; recovery_action?: string } | null;
    }>("/api/providers/boss/status"),
  resetBossCircuit: () => req<{ ok: boolean }>("/api/providers/boss/reset-circuit", { method: "POST", body: "{}" }),
  getUpworkStatus: () =>
    req<{
      provider: string;
      runtime: { available: boolean; binary: string; version: string; error?: string };
      circuit: { status: "closed" | "open"; reason?: string; recovery_action?: string } | null;
    }>("/api/providers/upwork/status"),
  resetUpworkCircuit: () => req<{ ok: boolean }>("/api/providers/upwork/reset-circuit", { method: "POST", body: "{}" }),
  getPackages: () => req<{ packages: ProviderPackageStatus[] }>("/api/providers/packages"),
  installPackage: (id: string) =>
    req<{ id: string; ok: boolean; logs: string[]; error?: string; health?: ProviderPackageStatus }>(
      `/api/providers/packages/${encodeURIComponent(id)}/install`,
      { method: "POST", body: "{}" },
    ),
  registerPackage: (payload: Record<string, unknown>) =>
    req<{ spec: unknown; installResult?: unknown }>("/api/providers/packages/register", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getConfig: () =>
    req<{ providers_yml: string; blocklist_yml: string; cv_md: string; rubric_yml: string }>("/api/config"),
  saveProvidersConfig: (yaml: string) =>
    req<{ ok: boolean }>("/api/config/providers", { method: "PUT", body: JSON.stringify({ yaml }) }),
  saveProfileConfig: (patch: { cv_md?: string; rubric_yml?: string; blocklist_yml?: string }) =>
    req<{ ok: boolean }>("/api/config/profile", { method: "PUT", body: JSON.stringify(patch) }),
};
