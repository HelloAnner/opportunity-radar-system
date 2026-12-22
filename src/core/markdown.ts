import YAML from "yaml";
import type {
  ConversationMessage,
  OpportunityFrontmatter,
  OpportunityRecord,
  OpportunitySections,
  Stage,
} from "./types.js";

const SECTION_HEADERS = {
  description: "## Job Description",
  evaluation: "## Triage Evaluation",
  dossier: "## Verified Intelligence Dossier",
  conversation: "## Conversation History",
  human_notes: "## Human Notes",
  sources: "## Sources",
} as const;

function serializeConversation(messages: ConversationMessage[]): string {
  if (!messages || messages.length === 0) {
    return "_No conversation history yet._";
  }
  const readable = messages
    .map((m) => {
      const roleLabel =
        m.role === "me"
          ? "Me"
          : m.role === "recruiter"
            ? "Recruiter/HR"
            : m.role === "assistant"
              ? "AI Assistant"
              : "System";
      const timeStr = m.ts.slice(0, 16).replace("T", " ");
      const singleLine = m.content.replace(/\r?\n/g, "\n  ");
      return `- **[${timeStr}] ${roleLabel} (${m.channel}):** ${singleLine}`;
    })
    .join("\n");

  const jsonPayload = JSON.stringify(messages);
  return `${readable}\n\n<!-- conversation_json:${jsonPayload} -->`;
}

function parseConversation(rawSection: string): ConversationMessage[] {
  if (!rawSection || rawSection.trim() === "_No conversation history yet._") {
    return [];
  }
  const match = rawSection.match(/<!--\s*conversation_json:([\s\S]*?)\s*-->/);
  if (match && match[1]) {
    try {
      const parsed = JSON.parse(match[1]) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (m): m is ConversationMessage =>
            Boolean(m && typeof m === "object" && "content" in m && "role" in m),
        );
      }
    } catch {
      // Fallback to empty if malformed
    }
  }
  return [];
}

export function serializeOpportunityMarkdown(
  frontmatter: OpportunityFrontmatter,
  sections: OpportunitySections,
): string {
  const cleanFm = Object.fromEntries(
    Object.entries(frontmatter).filter(([, v]) => v !== undefined),
  );
  const yamlStr = YAML.stringify(cleanFm, {
    lineWidth: 120,
    defaultStringType: "PLAIN",
  }).trimEnd();

  const bodyParts: string[] = [
    `# ${frontmatter.company} — ${frontmatter.title}`,
    "",
    SECTION_HEADERS.description,
    (sections.description || "_No description captured._").trim(),
    "",
    SECTION_HEADERS.evaluation,
    (sections.evaluation || "_Pending evaluation._").trim(),
    "",
    SECTION_HEADERS.dossier,
    (sections.dossier || "_Pending follow-up pool research._").trim(),
    "",
    SECTION_HEADERS.conversation,
    serializeConversation(sections.conversation ?? []),
    "",
    SECTION_HEADERS.human_notes,
    (sections.human_notes || "").trim(),
    "",
    SECTION_HEADERS.sources,
    (sections.sources || (frontmatter.url ? `- [origin] ${frontmatter.url}` : "_No sources._")).trim(),
    "",
  ];

  return `---\n${yamlStr}\n---\n\n${bodyParts.join("\n")}`;
}

export function parseOpportunityMarkdown(
  raw: string,
  filePath: string,
  fallbackStage: Stage,
): OpportunityRecord {
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!fmMatch) {
    throw new Error(`Invalid opportunity markdown (missing YAML frontmatter): ${filePath}`);
  }

  const parsedFm = YAML.parse(fmMatch[1] ?? "") as Partial<OpportunityFrontmatter>;
  const body = fmMatch[2] ?? "";

  const now = new Date().toISOString();
  const frontmatter: OpportunityFrontmatter = {
    id: parsedFm.id ?? "unknown",
    stage: fallbackStage,
    status: parsedFm.status ?? "raw_lead",
    company: parsedFm.company ?? "Unknown Company",
    company_en: parsedFm.company_en,
    company_norm: parsedFm.company_norm ?? "unknown_company",
    title: parsedFm.title ?? "Untitled Position",
    title_en: parsedFm.title_en,
    title_norm: parsedFm.title_norm ?? "untitled_position",
    city: parsedFm.city ?? "unspecified",
    city_en: parsedFm.city_en,
    salary: parsedFm.salary ?? "",
    salary_en: parsedFm.salary_en,
    salary_min_k: parsedFm.salary_min_k,
    salary_max_k: parsedFm.salary_max_k,
    job_type: parsedFm.job_type ?? "",
    job_type_en: parsedFm.job_type_en,
    url: parsedFm.url ?? "",
    alternate_urls: Array.isArray(parsedFm.alternate_urls) ? parsedFm.alternate_urls : [],
    provider: parsedFm.provider ?? "manual",
    providers:
      Array.isArray(parsedFm.providers) && parsedFm.providers.length > 0
        ? parsedFm.providers
        : [parsedFm.provider ?? "manual"],
    source_job_id: parsedFm.source_job_id ?? "",
    hard_key: parsedFm.hard_key ?? "",
    cluster_key: parsedFm.cluster_key ?? "",
    jd_simhash: parsedFm.jd_simhash ?? "0000000000000000",
    rule_id: parsedFm.rule_id ?? "manual",
    track: parsedFm.track ?? "active_job_search",
    priority: parsedFm.priority ?? "normal",
    hr_active_days: parsedFm.hr_active_days,
    posted_at: parsedFm.posted_at,
    first_seen_at: parsedFm.first_seen_at ?? now,
    last_seen_at: parsedFm.last_seen_at ?? now,
    sighting_age_days: parsedFm.sighting_age_days ?? 0,
    ghost_job: Boolean(parsedFm.ghost_job),
    fit_score: parsedFm.fit_score,
    scorer_mode: parsedFm.scorer_mode,
    pros: Array.isArray(parsedFm.pros) ? parsedFm.pros : [],
    red_flags: Array.isArray(parsedFm.red_flags) ? parsedFm.red_flags : [],
    open_questions: Array.isArray(parsedFm.open_questions) ? parsedFm.open_questions : [],
    triage_summary: parsedFm.triage_summary,
    research_status: parsedFm.research_status ?? "none",
    research_budget_used: parsedFm.research_budget_used,
    company_intel: parsedFm.company_intel,
    pool_tier: parsedFm.pool_tier,
    tg_msg_id: parsedFm.tg_msg_id,
    boss_meta: parsedFm.boss_meta,
    contact_email: parsedFm.contact_email,
    email_sent_at: parsedFm.email_sent_at,
    tags: Array.isArray(parsedFm.tags) ? parsedFm.tags : [],
    archive_reason: parsedFm.archive_reason,
    created_at: parsedFm.created_at ?? now,
    updated_at: parsedFm.updated_at ?? now,
  };

  const sections = extractSections(body);
  return { frontmatter, sections, filePath, rawMarkdown: raw };
}

function extractSections(body: string): OpportunitySections {
  const keys: Array<{ key: keyof typeof SECTION_HEADERS; heading: string }> = [
    { key: "description", heading: SECTION_HEADERS.description },
    { key: "evaluation", heading: SECTION_HEADERS.evaluation },
    { key: "dossier", heading: SECTION_HEADERS.dossier },
    { key: "conversation", heading: SECTION_HEADERS.conversation },
    { key: "human_notes", heading: SECTION_HEADERS.human_notes },
    { key: "sources", heading: SECTION_HEADERS.sources },
  ];

  const positions: Array<{ key: keyof typeof SECTION_HEADERS; start: number; contentStart: number }> =
    [];
  for (const item of keys) {
    const idx = body.indexOf(item.heading);
    if (idx !== -1) {
      positions.push({
        key: item.key,
        start: idx,
        contentStart: idx + item.heading.length,
      });
    }
  }
  positions.sort((a, b) => a.start - b.start);

  const rawMap: Record<keyof typeof SECTION_HEADERS, string> = {
    description: "",
    evaluation: "",
    dossier: "",
    conversation: "",
    human_notes: "",
    sources: "",
  };

  for (let i = 0; i < positions.length; i++) {
    const cur = positions[i]!;
    const next = positions[i + 1];
    rawMap[cur.key] = body.slice(cur.contentStart, next ? next.start : undefined).trim();
  }

  return {
    description: rawMap.description,
    evaluation: rawMap.evaluation,
    dossier: rawMap.dossier,
    conversation: parseConversation(rawMap.conversation),
    human_notes: rawMap.human_notes,
    sources: rawMap.sources,
  };
}
