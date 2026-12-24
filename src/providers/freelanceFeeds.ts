import { parseProjectBudget, shortHash } from "../core/simhash.js";
import type { RadarStore } from "../core/store.js";
import type { FreelanceFeedRule, RawLeadInput, RuleRunResult } from "../core/types.js";

const DEFAULT_UA = "OpportunityRadar/1.0 (+local-first)";

async function fetchText(
  url: string,
  opts?: { timeoutMs?: number; headers?: Record<string, string> },
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 15_000);
  try {
    const res = await fetch(url, {
      headers: { "user-agent": DEFAULT_UA, ...(opts?.headers ?? {}) },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson<T>(
  url: string,
  opts?: { timeoutMs?: number; headers?: Record<string, string> },
): Promise<T> {
  const text = await fetchText(url, {
    timeoutMs: opts?.timeoutMs,
    headers: { accept: "application/json", ...(opts?.headers ?? {}) },
  });
  return JSON.parse(text) as T;
}

export function decodeHtmlText(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<\/?p\b[^>]*>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x2F;/gi, "/")
    .replace(/&#x27;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return Number.isFinite(code) ? String.fromCharCode(code) : "";
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function extractContactEmail(text: string): string | undefined {
  const matches = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g);
  if (!matches) return undefined;
  return matches.find(
    (email) => !/(noreply|no-reply|example\.com|sentry\.io|users\.noreply\.github\.com)/i.test(email),
  );
}

function matchesKeywords(
  text: string,
  keywords?: string[],
  excludeKeywords?: string[],
): boolean {
  const hay = text.toLowerCase();
  if (excludeKeywords?.length) {
    if (excludeKeywords.some((kw) => kw && hay.includes(kw.toLowerCase()))) {
      return false;
    }
  }
  if (!keywords?.length) return true;
  return keywords.some((kw) => kw && hay.includes(kw.toLowerCase()));
}

function isWithinDays(dateInput: string | number | undefined, maxDays: number): boolean {
  if (!dateInput) return true;
  const ts =
    typeof dateInput === "number"
      ? dateInput > 1e12
        ? dateInput
        : dateInput * 1000
      : Date.parse(dateInput);
  if (!Number.isFinite(ts)) return true;
  const ageDays = (Date.now() - ts) / (1000 * 3600 * 24);
  return ageDays <= maxDays;
}

/**
 * Determines whether an HN Freelancer thread comment is a client hiring a freelancer
 * (as opposed to a freelancer advertising SEEKING WORK).
 */
export function isHnClientSeekingFreelancer(plainText: string): boolean {
  const head = plainText.slice(0, 260).toLowerCase();
  const full = plainText.toLowerCase();
  if (/^\s*(?:seeking\s+work|available\s+for\s+(?:work|hire)|for\s+hire|freelancer\s+available)\b/i.test(head)) {
    return false;
  }
  if (/\bseeking\s+work\b/i.test(head) && !/\bseeking\s+freelancer\b/i.test(head)) {
    return false;
  }
  return (
    /\bseeking\s+freelancer\b/i.test(full) ||
    /\blooking\s+for\s+(?:a\s+|an\s+)?(?:freelancer|contractor|consultant|engineer|developer)\b/i.test(full) ||
    /\bhiring\s+(?:a\s+|an\s+)?(?:freelancer|contractor|consultant|part[- ]time)\b/i.test(full) ||
    /\b(?:contract|freelance|part[- ]time|fractional|consulting)\b/i.test(head)
  );
}

interface HnHit {
  objectID: string;
  parent_id?: number;
  story_id?: number;
  author?: string;
  title?: string;
  comment_text?: string;
  created_at?: string;
}

async function fetchHnFreelanceLeads(rule: FreelanceFeedRule): Promise<RawLeadInput[]> {
  const leads: RawLeadInput[] = [];
  const seenIds = new Set<string>();

  const [freelanceStories, hiringStories] = await Promise.all([
    fetchJson<{ hits?: HnHit[] }>(
      "https://hn.algolia.com/api/v1/search_by_date?tags=story&query=%22Ask+HN:+Freelancer%22&hitsPerPage=2",
    ).catch(() => ({ hits: [] })),
    fetchJson<{ hits?: HnHit[] }>(
      "https://hn.algolia.com/api/v1/search_by_date?tags=story&query=%22Ask+HN:+Who+is+hiring%22&hitsPerPage=1",
    ).catch(() => ({ hits: [] })),
  ]);

  const storyTasks: Array<{ storyId: string; mode: "freelancer" | "hiring"; storyTitle: string }> = [];
  for (const s of freelanceStories.hits ?? []) {
    if (s.objectID && isWithinDays(s.created_at, Math.max(rule.recent_days, 45))) {
      storyTasks.push({ storyId: s.objectID, mode: "freelancer", storyTitle: s.title || "Ask HN: Freelancer?" });
    }
  }
  for (const s of hiringStories.hits ?? []) {
    if (s.objectID && isWithinDays(s.created_at, Math.max(rule.recent_days, 45))) {
      storyTasks.push({ storyId: s.objectID, mode: "hiring", storyTitle: s.title || "Ask HN: Who is hiring?" });
    }
  }

  for (const task of storyTasks) {
    if (leads.length >= rule.max_items) break;
    const querySuffix =
      task.mode === "hiring"
        ? "&query=contract"
        : "";
    const res = await fetchJson<{ hits?: HnHit[] }>(
      `https://hn.algolia.com/api/v1/search_by_date?tags=comment,story_${encodeURIComponent(task.storyId)}&hitsPerPage=100${querySuffix}`,
    ).catch(() => ({ hits: [] }));

    for (const hit of res.hits ?? []) {
      if (leads.length >= rule.max_items) break;
      if (!hit.objectID || seenIds.has(hit.objectID)) continue;
      if (hit.parent_id && String(hit.parent_id) !== String(task.storyId)) continue;
      if (!isWithinDays(hit.created_at, Math.max(rule.recent_days, 35))) continue;

      const text = decodeHtmlText(hit.comment_text ?? "");
      if (text.length < 60) continue;

      if (task.mode === "freelancer") {
        if (!isHnClientSeekingFreelancer(text)) continue;
      } else {
        if (!/\b(contract|freelance|part[- ]time|consulting|fractional|contractor)\b/i.test(text)) continue;
      }

      if (!matchesKeywords(text, rule.keywords, rule.exclude_keywords)) continue;

      seenIds.add(hit.objectID);
      const firstLine = (text.split(/\r?\n/)[0] ?? "").trim();
      const parts = firstLine.split("|").map((p) => p.trim()).filter(Boolean);
      const companyCandidate =
        parts.find((p) => !/^(seeking\s+freelancer|remote|onsite|hybrid|full[- ]time|part[- ]time|contract)$/i.test(p)) ||
        `HN:${hit.author || hit.objectID}`;
      const titleCandidate =
        parts.slice(1).find((p) => p.length >= 6 && p.length <= 90 && !/^https?:\/\//i.test(p)) ||
        `${task.mode === "freelancer" ? "HN Freelance Project" : "HN Contract Role"} — ${companyCandidate}`;
      const budget = parseProjectBudget(text);
      const contactEmail = extractContactEmail(text);

      leads.push({
        provider: "freelance_feeds",
        rule_id: rule.id,
        track: rule.track,
        priority: rule.priority,
        source_job_id: `hn:${hit.objectID}`,
        company: companyCandidate.slice(0, 80),
        title: titleCandidate.slice(0, 120),
        city: /\bremote\b/i.test(text) ? "Remote (Global)" : "Global",
        salary: budget.summary || "",
        job_type: "Contract / Freelance",
        url: `https://news.ycombinator.com/item?id=${hit.objectID}`,
        posted_at: hit.created_at,
        contact_email: contactEmail,
        description: [
          `Source: ${task.storyTitle}`,
          hit.author ? `Author: ${hit.author}` : "",
          budget.summary ? `Detected Budget: ${budget.summary}` : "",
          contactEmail ? `Contact Email: ${contactEmail}` : "",
          "",
          text.slice(0, 2800),
        ]
          .filter(Boolean)
          .join("\n"),
        tags: ["source:hn_freelance", "side_hustle", "global"],
      });
    }
  }

  return leads;
}

interface GitHubIssueItem {
  id: number;
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
  repository_url: string;
  updated_at?: string;
  created_at?: string;
  labels?: Array<{ name?: string }>;
  user?: { login?: string };
}

async function fetchGitHubBountyLeads(rule: FreelanceFeedRule): Promise<RawLeadInput[]> {
  const leads: RawLeadInput[] = [];
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
  };
  if (process.env.GITHUB_TOKEN?.trim()) {
    headers.authorization = `Bearer ${process.env.GITHUB_TOKEN.trim()}`;
  }

  const queries = [
    'is:issue is:open label:bounty ("$" OR "USD" OR "USDC" OR "algora")',
    'is:issue is:open "algora.io" ("agent" OR "ai" OR "llm" OR "mcp" OR "automation" OR "typescript" OR "python")',
  ];

  const seenUrls = new Set<string>();

  for (const q of queries) {
    if (leads.length >= rule.max_items) break;
    const url = `https://api.github.com/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=25`;
    const data = await fetchJson<{ items?: GitHubIssueItem[] }>(url, { headers }).catch(() => ({
      items: [],
    }));

    for (const issue of data.items ?? []) {
      if (leads.length >= rule.max_items) break;
      if (!issue.html_url || seenUrls.has(issue.html_url)) continue;
      if (!isWithinDays(issue.updated_at || issue.created_at, rule.recent_days)) continue;

      const repoSlug = issue.repository_url.replace(/^https:\/\/api\.github\.com\/repos\//, "");
      const labels = (issue.labels ?? []).map((l) => l.name ?? "").filter(Boolean);
      const bodyText = (issue.body ?? "").replace(/\r\n/g, "\n").trim();
      const combined = `${repoSlug} ${issue.title} ${labels.join(" ")} ${bodyText.slice(0, 1800)}`;

      if (!matchesKeywords(combined, rule.keywords, rule.exclude_keywords)) continue;

      // Require clear cash/USD/USDC/Algora bounty signal to filter out joke/token spam
      const budget = parseProjectBudget(`${issue.title} ${labels.join(" ")} ${bodyText.slice(0, 800)}`);
      const hasCashSignal =
        Boolean(budget.fixedUsd || budget.hourlyUsd || budget.fixedRmb) ||
        /\b(algora|usdc|usdt|usd|\$\s*\d{2,})\b/i.test(`${issue.title} ${labels.join(" ")} ${bodyText.slice(0, 600)}`);
      if (!hasCashSignal) continue;

      seenUrls.add(issue.html_url);
      leads.push({
        provider: "freelance_feeds",
        rule_id: rule.id,
        track: rule.track,
        priority: rule.priority,
        source_job_id: `ghbounty:${issue.id}`,
        company: repoSlug || "GitHub",
        title: issue.title.slice(0, 140),
        city: "Remote (Global)",
        salary: budget.summary || labels.find((l) => /\$|usd|bounty/i.test(l)) || "Paid Bounty",
        job_type: "Bounty",
        url: issue.html_url,
        posted_at: issue.updated_at || issue.created_at,
        description: [
          `Source: GitHub Bounty (${repoSlug}#${issue.number})`,
          labels.length ? `Labels: ${labels.join(", ")}` : "",
          budget.summary ? `Detected Bounty: ${budget.summary}` : "",
          "",
          bodyText.slice(0, 2600) || issue.title,
        ]
          .filter(Boolean)
          .join("\n"),
        tags: ["source:github_bounties", "bounty", "side_hustle", "global"],
      });
    }
  }

  return leads;
}

interface RemoteOkItem {
  id?: string | number;
  slug?: string;
  date?: string;
  company?: string;
  position?: string;
  tags?: string[];
  description?: string;
  location?: string;
  apply_url?: string;
  url?: string;
  salary_min?: number;
  salary_max?: number;
}

async function fetchRemoteBoardsLeads(rule: FreelanceFeedRule): Promise<RawLeadInput[]> {
  const leads: RawLeadInput[] = [];
  const seenKeys = new Set<string>();

  const [rokRes, wwrRes] = await Promise.allSettled([
    fetchJson<RemoteOkItem[]>("https://remoteok.com/api"),
    fetchText("https://weworkremotely.com/categories/remote-programming-jobs.rss"),
  ]);

  if (rokRes.status === "fulfilled" && Array.isArray(rokRes.value)) {
    for (const item of rokRes.value.slice(1)) {
      if (leads.length >= rule.max_items) break;
      if (!item.position || !item.company) continue;
      if (!isWithinDays(item.date, rule.recent_days)) continue;

      const desc = decodeHtmlText(item.description ?? "");
      const tags = Array.isArray(item.tags) ? item.tags : [];
      const hay = `${item.company} ${item.position} ${tags.join(" ")} ${desc.slice(0, 1500)}`;
      if (!matchesKeywords(hay, rule.keywords, rule.exclude_keywords)) continue;

      // For side-hustle track, prefer contract/freelance/part-time OR strong AI/Agent/Automation focus
      const isContractLike = /\b(contract|freelance|part[- ]time|consultant|fractional|contractor|hourly|project)\b/i.test(hay);
      const isStrongAiTooling = /\b(ai agent|llm|mcp|automation|workflow|n8n)\b/i.test(hay);
      if (!isContractLike && !isStrongAiTooling) continue;

      const key = `remoteok:${item.id ?? item.slug ?? shortHash(`${item.company}:${item.position}`, 10)}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const budget = parseProjectBudget(`${item.position} ${desc.slice(0, 1200)}`);
      const salaryText =
        budget.summary ||
        (item.salary_min && item.salary_max
          ? `$${Math.round(item.salary_min / 1000)}k-$${Math.round(item.salary_max / 1000)}k/yr`
          : "");

      leads.push({
        provider: "freelance_feeds",
        rule_id: rule.id,
        track: rule.track,
        priority: rule.priority,
        source_job_id: key,
        company: item.company.trim(),
        title: item.position.trim(),
        city: item.location?.trim() || "Remote (Global)",
        salary: salaryText,
        job_type: isContractLike ? "Contract / Remote" : "Remote",
        url: item.apply_url || item.url || "https://remoteok.com",
        posted_at: item.date,
        contact_email: extractContactEmail(desc),
        description: [
          `Source: RemoteOK`,
          tags.length ? `Tags: ${tags.join(", ")}` : "",
          salaryText ? `Comp/Budget: ${salaryText}` : "",
          "",
          desc.slice(0, 2600),
        ]
          .filter(Boolean)
          .join("\n"),
        tags: ["source:remoteok", "side_hustle", "global"],
      });
    }
  }

  if (wwrRes.status === "fulfilled" && wwrRes.value) {
    const xml = wwrRes.value;
    const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(xml)) !== null) {
      if (leads.length >= rule.max_items) break;
      const block = m[1] ?? "";
      const rawTitle = decodeHtmlText(block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
      const link = decodeHtmlText(block.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? "");
      const pubDate = decodeHtmlText(block.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1] ?? "");
      const jobType = decodeHtmlText(block.match(/<type[^>]*>([\s\S]*?)<\/type>/i)?.[1] ?? "");
      const region = decodeHtmlText(block.match(/<region[^>]*>([\s\S]*?)<\/region>/i)?.[1] ?? "");
      const desc = decodeHtmlText(block.match(/<description[^>]*>([\s\S]*?)<\/description>/i)?.[1] ?? "");
      if (!rawTitle || !isWithinDays(pubDate, rule.recent_days)) continue;

      const colonIdx = rawTitle.indexOf(":");
      const company = colonIdx > 0 ? rawTitle.slice(0, colonIdx).trim() : "WeWorkRemotely";
      const title = colonIdx > 0 ? rawTitle.slice(colonIdx + 1).trim() : rawTitle;
      const hay = `${company} ${title} ${jobType} ${desc.slice(0, 1500)}`;

      if (!matchesKeywords(hay, rule.keywords, rule.exclude_keywords)) continue;
      const isContractLike = /\b(contract|freelance|part[- ]time|consultant)\b/i.test(`${jobType} ${hay}`);
      const isStrongAiTooling = /\b(ai agent|llm|mcp|automation|workflow)\b/i.test(hay);
      if (!isContractLike && !isStrongAiTooling) continue;

      const key = `wwr:${shortHash(link || rawTitle, 12)}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const budget = parseProjectBudget(`${title} ${desc.slice(0, 1200)}`);
      leads.push({
        provider: "freelance_feeds",
        rule_id: rule.id,
        track: rule.track,
        priority: rule.priority,
        source_job_id: key,
        company,
        title,
        city: region || "Remote (Global)",
        salary: budget.summary || "",
        job_type: jobType || (isContractLike ? "Contract" : "Remote"),
        url: link,
        posted_at: pubDate ? new Date(pubDate).toISOString() : undefined,
        contact_email: extractContactEmail(desc),
        description: [
          `Source: WeWorkRemotely`,
          jobType ? `Type: ${jobType}` : "",
          region ? `Region: ${region}` : "",
          "",
          desc.slice(0, 2600),
        ]
          .filter(Boolean)
          .join("\n"),
        tags: ["source:weworkremotely", "side_hustle", "global"],
      });
    }
  }

  return leads;
}

interface V2exTopic {
  id: number;
  title: string;
  url: string;
  content?: string;
  created?: number;
  replies?: number;
  member?: { username?: string };
  node?: { name?: string; title?: string };
}

async function fetchV2exLeads(rule: FreelanceFeedRule): Promise<RawLeadInput[]> {
  const nodes = rule.nodes?.length ? rule.nodes : ["remote", "outsourcing", "jobs"];
  const responses = await Promise.allSettled(
    nodes.map((node) =>
      fetchJson<V2exTopic[]>(
        `https://www.v2ex.com/api/topics/show.json?node_name=${encodeURIComponent(node)}`,
      ).then((topics) => ({ node, topics })),
    ),
  );

  const leads: RawLeadInput[] = [];
  const seenIds = new Set<number>();

  for (const res of responses) {
    if (res.status !== "fulfilled" || !Array.isArray(res.value.topics)) continue;
    const { node, topics } = res.value;
    for (const topic of topics) {
      if (leads.length >= rule.max_items) break;
      if (!topic.id || seenIds.has(topic.id)) continue;
      if (!isWithinDays(topic.created, rule.recent_days)) continue;

      const title = (topic.title ?? "").trim();
      const content = (topic.content ?? "").trim();
      if (!title) continue;
      // Skip administrative / self-promotion / job-seeker posts
      if (/申请删除|删帖|水深火热|求职|求捞|求推荐|个人接单|接外包|接私活|自荐/.test(title)) continue;

      const hay = `${title}\n${content}`;
      // For general `jobs` node, require a side-hustle/remote/contract/project signal
      if (
        node === "jobs" &&
        !/兼职|外包|远程|项目制|接单|独立开发|顾问|合作|定制|contract|freelance|remote|part[- ]time/i.test(hay)
      ) {
        continue;
      }
      if (!matchesKeywords(hay, rule.keywords, rule.exclude_keywords)) continue;

      seenIds.add(topic.id);
      const budget = parseProjectBudget(hay);
      const email = extractContactEmail(content);

      leads.push({
        provider: "freelance_feeds",
        rule_id: rule.id,
        track: rule.track,
        priority: rule.priority,
        source_job_id: `v2ex:${topic.id}`,
        company: `V2EX/${topic.member?.username || node}`,
        title: title.slice(0, 140),
        city: /远程|remote/i.test(hay) ? "远程 (CN)" : "国内 / 远程",
        salary: budget.summary || "",
        job_type: node === "outsourcing" ? "项目外包" : "远程 / 兼职",
        url: topic.url || `https://www.v2ex.com/t/${topic.id}`,
        posted_at: topic.created ? new Date(topic.created * 1000).toISOString() : undefined,
        contact_email: email,
        description: [
          `Source: V2EX (${topic.node?.title || node})`,
          topic.member?.username ? `Author: ${topic.member.username}` : "",
          budget.summary ? `Detected Budget: ${budget.summary}` : "",
          email ? `Contact Email: ${email}` : "",
          "",
          content.slice(0, 2600) || title,
        ]
          .filter(Boolean)
          .join("\n"),
        tags: ["source:v2ex", `v2ex:${node}`, "side_hustle", "cn"],
      });
    }
  }

  return leads;
}

interface EleduckPostSummary {
  id: string;
  title?: string;
  full_title?: string;
  summary?: string;
  published_at?: string;
  closed?: boolean;
  deleted?: boolean;
  tags?: Array<{ name?: string; tag_group?: { code?: string; name?: string } }>;
  user?: { nickname?: string };
}

async function fetchEleduckLeads(rule: FreelanceFeedRule): Promise<RawLeadInput[]> {
  const leads: RawLeadInput[] = [];
  const seenIds = new Set<string>();

  const pages = await Promise.allSettled([
    fetchJson<{ posts?: EleduckPostSummary[] }>("https://svc.eleduck.com/api/v1/posts?category=5&page=1"),
    fetchJson<{ posts?: EleduckPostSummary[] }>("https://svc.eleduck.com/api/v1/posts?category=5&page=2"),
  ]);

  const candidates: EleduckPostSummary[] = [];
  for (const page of pages) {
    if (page.status !== "fulfilled") continue;
    for (const p of page.value.posts ?? []) {
      if (!p.id || seenIds.has(p.id) || p.closed || p.deleted) continue;
      if (!isWithinDays(p.published_at, rule.recent_days)) continue;
      const title = (p.full_title || p.title || "").trim();
      const summary = (p.summary ?? "").trim();
      if (!title || /找一位合伙|投资人|求职|接活/.test(title)) continue;

      const tagNames = (p.tags ?? []).map((t) => t.name ?? "").filter(Boolean);
      const hay = `${title}\n${tagNames.join(" ")}\n${summary}`;
      if (!matchesKeywords(hay, rule.keywords, rule.exclude_keywords)) continue;

      seenIds.add(p.id);
      candidates.push(p);
      if (candidates.length >= rule.max_items) break;
    }
    if (candidates.length >= rule.max_items) break;
  }

  // Enrich surviving candidates with full markdown content politely
  for (const post of candidates) {
    let rawContent = (post.summary ?? "").trim();
    try {
      const detail = await fetchJson<{ post?: { raw_content?: string } }>(
        `https://svc.eleduck.com/api/v1/posts/${encodeURIComponent(post.id)}`,
        { timeoutMs: 10_000 },
      );
      if (detail.post?.raw_content?.trim()) {
        rawContent = detail.post.raw_content.trim();
      }
    } catch {
      // Keep summary if detail fetch fails
    }

    const title = (post.full_title || post.title || "").trim();
    const tagNames = (post.tags ?? []).map((t) => t.name ?? "").filter(Boolean);
    const hireType = post.tags?.find((t) => t.tag_group?.code === "hire_type")?.name;
    const jobType = post.tags?.find((t) => t.tag_group?.code === "job_type")?.name;
    const cityTag = post.tags?.find((t) => t.tag_group?.code === "city")?.name;
    const budget = parseProjectBudget(`${title}\n${rawContent}`);
    const email = extractContactEmail(rawContent);

    leads.push({
      provider: "freelance_feeds",
      rule_id: rule.id,
      track: rule.track,
      priority: rule.priority,
      source_job_id: `eleduck:${post.id}`,
      company: post.user?.nickname ? `电鸭/${post.user.nickname}` : "电鸭社区",
      title: title.slice(0, 140),
      city: cityTag && cityTag !== "其他" ? `${cityTag} / 远程` : "远程 (CN)",
      salary: budget.summary || "",
      job_type: [hireType, jobType].filter(Boolean).join(" · ") || "远程 / 项目制",
      url: `https://eleduck.com/posts/${post.id}`,
      posted_at: post.published_at,
      contact_email: email,
      description: [
        `Source: 电鸭社区 (Eleduck)`,
        tagNames.length ? `Tags: ${tagNames.join(", ")}` : "",
        budget.summary ? `Detected Budget: ${budget.summary}` : "",
        email ? `Contact Email: ${email}` : "",
        "",
        rawContent.slice(0, 2800),
      ]
        .filter(Boolean)
        .join("\n"),
      tags: ["source:eleduck", "side_hustle", "cn"],
    });
  }

  return leads;
}

export async function runFreelanceFeedRule(
  rule: FreelanceFeedRule,
  store: RadarStore,
): Promise<RuleRunResult> {
  const startedAt = new Date().toISOString();
  const result: RuleRunResult = {
    provider: "freelance_feeds",
    rule_id: rule.id,
    started_at: startedAt,
    finished_at: startedAt,
    fetched: 0,
    ingested: 0,
    deduped: 0,
    cross_merged: 0,
    deadlettered: 0,
  };

  try {
    let leads: RawLeadInput[] = [];
    if (rule.source === "hn_freelance") {
      leads = await fetchHnFreelanceLeads(rule);
    } else if (rule.source === "github_bounties") {
      leads = await fetchGitHubBountyLeads(rule);
    } else if (rule.source === "remote_boards") {
      leads = await fetchRemoteBoardsLeads(rule);
    } else if (rule.source === "v2ex") {
      leads = await fetchV2exLeads(rule);
    } else if (rule.source === "eleduck") {
      leads = await fetchEleduckLeads(rule);
    }

    result.fetched = leads.length;
    for (const lead of leads) {
      if (!lead.title || !lead.company) {
        result.deadlettered += 1;
        store.recordDeadletter("freelance_feeds", rule.id, lead, "Missing title or company");
        continue;
      }
      const outcome = store.ingestLead(lead);
      if (outcome.action === "ingested") result.ingested += 1;
      else if (outcome.action === "cross_merged") result.cross_merged += 1;
      else result.deduped += 1;
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }

  result.finished_at = new Date().toISOString();
  store.recordRuleRun(result);
  store.emitActivity({
    type: "ingest",
    provider: "freelance_feeds",
    rule_id: rule.id,
    message: `Freelance Feeds [${rule.id} / ${rule.source}]: fetched ${result.fetched}, ingested ${result.ingested}, deduped ${result.deduped}${result.error ? ` (${result.error})` : ""}`,
  });
  return result;
}
