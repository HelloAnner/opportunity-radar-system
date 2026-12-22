import fs from "node:fs";
import path from "node:path";
import { shortHash } from "../core/simhash.js";
import type { RadarStore } from "../core/store.js";
import type { RawLeadInput, RuleRunResult, UrlWatchRule } from "../core/types.js";

interface UrlSnapshot {
  etag?: string;
  last_checked_at: string;
  seen_hashes: string[];
}

interface ExtractedItem {
  title: string;
  url: string;
  company: string;
  description: string;
}

function loadSnapshots(filePath: string): Record<string, UrlSnapshot> {
  if (!fs.existsSync(filePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, UrlSnapshot>;
  } catch {
    return {};
  }
}

function saveSnapshots(filePath: string, data: Record<string, UrlSnapshot>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractItemsFromFeedOrHtml(
  sourceUrl: string,
  body: string,
  contentType: string,
): ExtractedItem[] {
  const hostCompany = new URL(sourceUrl).hostname.replace(/^www\./, "").split(".")[0] ?? "web";

  // 1. JSON array/jobs feed
  if (contentType.includes("json") || body.trimStart().startsWith("{") || body.trimStart().startsWith("[")) {
    try {
      const parsed = JSON.parse(body) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { jobs?: unknown[] })?.jobs)
          ? (parsed as { jobs: unknown[] }).jobs
          : Array.isArray((parsed as { items?: unknown[] })?.items)
            ? (parsed as { items: unknown[] }).items
            : [];
      return arr
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
        .map((x) => ({
          title: String(x.title ?? x.name ?? x.position ?? "").trim(),
          url: String(x.url ?? x.link ?? x.absolute_url ?? sourceUrl).trim(),
          company: String(x.company ?? x.organization ?? hostCompany).trim(),
          description: String(x.description ?? x.summary ?? x.content ?? "").slice(0, 2000),
        }))
        .filter((x) => x.title.length > 0);
    } catch {
      // Fall through to XML/HTML parser
    }
  }

  // 2. RSS / Atom XML
  if (/<(item|entry)\b/i.test(body)) {
    const items: ExtractedItem[] = [];
    const blockRe = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(body)) !== null) {
      const block = m[2] ?? "";
      const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const linkMatch =
        block.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i) ||
        block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
      const descMatch =
        block.match(/<description[^>]*>([\s\S]*?)<\/description>/i) ||
        block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);
      const title = decodeXmlEntities(titleMatch?.[1] ?? "");
      const link = decodeXmlEntities(linkMatch?.[1] ?? sourceUrl);
      const desc = decodeXmlEntities(descMatch?.[1] ?? "");
      if (title) {
        items.push({ title, url: link || sourceUrl, company: hostCompany, description: desc });
      }
    }
    return items;
  }

  // 3. Generic HTML anchor extraction (for career pages)
  const items: ExtractedItem[] = [];
  const anchorRe = /<a\s+[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(body)) !== null) {
    const href = m[1] ?? "";
    const text = decodeXmlEntities(m[2] ?? "");
    if (text.length < 6 || text.length > 140) continue;
    let resolvedUrl = sourceUrl;
    try {
      resolvedUrl = new URL(href, sourceUrl).toString();
    } catch {
      continue;
    }
    if (/job|career|role|position|opening|hiring|engineer|apply/i.test(`${href} ${text}`)) {
      items.push({
        title: text,
        url: resolvedUrl,
        company: hostCompany,
        description: `Detected on watched page ${sourceUrl}`,
      });
    }
  }
  return items;
}

export async function runUrlWatchRule(
  rule: UrlWatchRule,
  store: RadarStore,
): Promise<RuleRunResult> {
  const startedAt = new Date().toISOString();
  const result: RuleRunResult = {
    provider: "url_watch",
    rule_id: rule.id,
    started_at: startedAt,
    finished_at: startedAt,
    fetched: 0,
    ingested: 0,
    deduped: 0,
    cross_merged: 0,
    deadlettered: 0,
  };

  const snapshots = loadSnapshots(store.paths.urlSnapshotsFile);
  const errors: string[] = [];

  for (const targetUrl of rule.urls) {
    if (result.fetched >= rule.max_items) break;
    try {
      const prev = snapshots[targetUrl];
      const headers: Record<string, string> = {
        "user-agent": "OpportunityRadar/1.0 (+local-first)",
      };
      if (prev?.etag) headers["if-none-match"] = prev.etag;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      const res = await fetch(targetUrl, { headers, signal: controller.signal });
      clearTimeout(timer);

      if (res.status === 304) continue;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const contentType = res.headers.get("content-type") ?? "";
      const body = await res.text();
      const extracted = extractItemsFromFeedOrHtml(targetUrl, body, contentType);
      const seenSet = new Set(prev?.seen_hashes ?? []);

      for (const item of extracted) {
        if (result.fetched >= rule.max_items) break;
        if (rule.keywords?.length) {
          const hay = `${item.title} ${item.description}`.toLowerCase();
          if (!rule.keywords.some((kw) => hay.includes(kw.toLowerCase()))) continue;
        }
        const itemHash = shortHash(`${item.url}:${item.title}`, 12);
        if (seenSet.has(itemHash)) {
          result.deduped += 1;
          continue;
        }
        seenSet.add(itemHash);
        result.fetched += 1;

        const lead: RawLeadInput = {
          provider: "url_watch",
          rule_id: rule.id,
          track: rule.track,
          priority: rule.priority,
          source_job_id: `url:${itemHash}`,
          company: item.company,
          title: item.title,
          url: item.url,
          description: item.description,
          tags: ["url_watch"],
        };
        const outcome = store.ingestLead(lead);
        if (outcome.action === "ingested") result.ingested += 1;
        else if (outcome.action === "cross_merged") result.cross_merged += 1;
        else result.deduped += 1;
      }

      snapshots[targetUrl] = {
        etag: res.headers.get("etag") ?? prev?.etag,
        last_checked_at: new Date().toISOString(),
        seen_hashes: Array.from(seenSet).slice(-500),
      };
    } catch (err) {
      errors.push(`${targetUrl}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  saveSnapshots(store.paths.urlSnapshotsFile, snapshots);
  if (errors.length > 0) result.error = errors.join(" ; ");
  result.finished_at = new Date().toISOString();
  store.recordRuleRun(result);
  store.emitActivity({
    type: "ingest",
    provider: "url_watch",
    rule_id: rule.id,
    message: `URL Watch [${rule.id}]: fetched ${result.fetched}, ingested ${result.ingested}${result.error ? ` (${result.error})` : ""}`,
  });
  return result;
}
