import fs from "node:fs";
import path from "node:path";
import { shortHash } from "../core/simhash.js";
import type { RadarStore } from "../core/store.js";
import type { CsvRule, RawLeadInput, RuleRunResult } from "../core/types.js";

/**
 * RFC-4180 compliant CSV parser (supports quoted fields, embedded commas, escaped quotes, CRLF/LF).
 */
export function parseCsvRecords(csvText: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  const text = csvText.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field.trim());
        field = "";
      } else if (ch === "\r" && next === "\n") {
        row.push(field.trim());
        rows.push(row);
        row = [];
        field = "";
        i++;
      } else if (ch === "\n") {
        row.push(field.trim());
        rows.push(row);
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }

  const nonEmpty = rows.filter((r) => r.some((cell) => cell.length > 0));
  if (nonEmpty.length < 2) return [];

  const headers = nonEmpty[0]!;
  const records: Array<Record<string, string>> = [];
  for (let i = 1; i < nonEmpty.length; i++) {
    const values = nonEmpty[i]!;
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const h = headers[c];
      if (h) obj[h] = values[c] ?? "";
    }
    records.push(obj);
  }
  return records;
}

function pickField(row: Record<string, string>, candidates: string[] | undefined): string {
  if (!candidates) return "";
  const lowerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(row)) {
    lowerMap.set(k.toLowerCase().trim(), v);
  }
  for (const key of candidates) {
    const direct = row[key];
    if (direct !== undefined && direct.trim() !== "") return direct.trim();
    const ci = lowerMap.get(key.toLowerCase().trim());
    if (ci !== undefined && ci.trim() !== "") return ci.trim();
  }
  return "";
}

export async function runCsvRule(
  rule: CsvRule,
  store: RadarStore,
  opts?: { forceReprocess?: boolean },
): Promise<RuleRunResult> {
  const startedAt = new Date().toISOString();
  const result: RuleRunResult = {
    provider: "csv_import",
    rule_id: rule.id,
    started_at: startedAt,
    finished_at: startedAt,
    fetched: 0,
    ingested: 0,
    deduped: 0,
    cross_merged: 0,
    deadlettered: 0,
  };

  const watchDir = store.paths.csvInputDir;
  fs.mkdirSync(watchDir, { recursive: true });
  const files = fs
    .readdirSync(watchDir)
    .filter((f) => f.toLowerCase().endsWith(".csv"))
    .sort();

  for (const filename of files) {
    const fullPath = path.join(watchDir, filename);
    const stat = fs.statSync(fullPath);
    const content = fs.readFileSync(fullPath, "utf8");
    const sig = `${stat.size}:${shortHash(content, 12)}`;

    if (!opts?.forceReprocess && store.isCsvProcessed(filename, sig)) {
      continue;
    }

    const rows = parseCsvRecords(content);
    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx]!;
      result.fetched += 1;

      const company = pickField(row, rule.column_map.company);
      const title = pickField(row, rule.column_map.title);
      if (!company || !title) {
        store.recordDeadletter("csv_import", rule.id, { filename, rowIndex: idx + 2, row }, "Missing company or title column");
        result.deadlettered += 1;
        continue;
      }

      const url = pickField(row, rule.column_map.url);
      const city = pickField(row, rule.column_map.city);
      const salary = pickField(row, rule.column_map.salary);
      const description = pickField(row, rule.column_map.description);
      const jobType = pickField(row, rule.column_map.job_type);

      const lead: RawLeadInput = {
        provider: "csv_import",
        rule_id: rule.id,
        track: rule.track,
        priority: rule.priority,
        source_job_id: `${filename}:${shortHash(`${company}:${title}:${url || idx}`, 10)}`,
        company,
        title,
        city,
        salary,
        job_type: jobType,
        url,
        description,
        tags: [`csv:${filename}`],
      };

      const outcome = store.ingestLead(lead);
      if (outcome.action === "ingested") result.ingested += 1;
      else if (outcome.action === "cross_merged") result.cross_merged += 1;
      else result.deduped += 1;
    }

    store.markCsvProcessed(filename, sig);
  }

  result.finished_at = new Date().toISOString();
  store.recordRuleRun(result);
  if (result.fetched > 0) {
    store.emitActivity({
      type: "ingest",
      provider: "csv_import",
      rule_id: rule.id,
      message: `CSV Import [${rule.id}]: parsed ${result.fetched} rows, ingested ${result.ingested}, cross-merged ${result.cross_merged}`,
    });
  }
  return result;
}
