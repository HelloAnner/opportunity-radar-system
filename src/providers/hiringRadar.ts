import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { shortHash } from "../core/simhash.js";
import type { RadarStore } from "../core/store.js";
import type { HiringRadarRule, RawLeadInput, RuleRunResult } from "../core/types.js";

const execFileAsync = promisify(execFile);

const HiringRadarJobSchema = z.object({
  title: z.string().min(1),
  company: z.string().default(""),
  dept: z.string().optional().default(""),
  team: z.string().optional().default(""),
  location: z.string().optional().default(""),
  remote: z.string().optional().default(""),
  type: z.string().optional().default(""),
  date: z.union([z.string(), z.number(), z.null()]).optional(),
  date_updated: z.union([z.string(), z.number(), z.null()]).optional(),
  req_id: z.union([z.string(), z.number(), z.null()]).optional(),
  comp: z.string().optional().default(""),
  jd: z.string().optional().default(""),
  url: z.string().optional().default(""),
});

const HiringRadarEnvelopeSchema = z.object({
  source: z.string().optional(),
  total: z.number().optional(),
  matched: z.number().optional(),
  jobs: z.array(z.unknown()).default([]),
});

function parseFlexibleDate(val: string | number | null | undefined): string | undefined {
  if (val === null || val === undefined || val === "") return undefined;
  if (typeof val === "number") {
    const ms = val > 1e12 ? val : val * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  const num = Number(val);
  if (!Number.isNaN(num) && /^\d{10,13}$/.test(val.trim())) {
    const ms = num > 1e12 ? num : num * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export async function runHiringRadarRule(
  rule: HiringRadarRule,
  store: RadarStore,
): Promise<RuleRunResult> {
  const startedAt = new Date().toISOString();
  const result: RuleRunResult = {
    provider: "hiring_radar",
    rule_id: rule.id,
    started_at: startedAt,
    finished_at: startedAt,
    fetched: 0,
    ingested: 0,
    deduped: 0,
    cross_merged: 0,
    deadlettered: 0,
  };

  const pkg = store.config
    .loadProviderPackages()
    .find((p) => p.provider_type === "hiring_radar");
  const pythonBin = path.resolve(
    store.paths.rootDir,
    pkg?.entrypoint ?? "vendor/Hiring-Radar/.venv/bin/python",
  );
  const scriptPath = path.resolve(
    store.paths.rootDir,
    pkg?.script_path ?? "vendor/Hiring-Radar/hiring_radar.py",
  );

  if (!fs.existsSync(pythonBin) || !fs.existsSync(scriptPath)) {
    result.error = "Hiring-Radar is not installed. Run `npm run providers:install` or click Install in Web UI.";
    result.finished_at = new Date().toISOString();
    store.recordRuleRun(result);
    return result;
  }

  // Build list of CLI invocations (local/company rules can specify multiple targets)
  const invocations: Array<{ label: string; args: string[] }> = [];
  const kwArg = rule.keywords?.length ? rule.keywords.join(",") : undefined;

  if (rule.mode === "local") {
    for (const target of rule.targets ?? []) {
      const args = [scriptPath, "--local", target, "--json"];
      if (kwArg) args.push("--keyword", kwArg);
      if (rule.recent_days !== undefined) args.push("--recent-days", String(rule.recent_days));
      if (rule.no_agency) args.push("--no-agency");
      invocations.push({ label: `local/${target}`, args });
    }
  } else if (rule.mode === "company") {
    const companies = rule.targets?.length ? rule.targets : rule.company ? [rule.company] : [];
    for (const co of companies) {
      const args = [scriptPath, co, "--json"];
      if (kwArg) args.push("--keyword", kwArg);
      if (rule.recent_days !== undefined) args.push("--recent-days", String(rule.recent_days));
      if (rule.no_agency) args.push("--no-agency");
      invocations.push({ label: `company/${co}`, args });
    }
  } else if (rule.mode === "ats" && rule.ats_kind && rule.ats_slug) {
    const args = [scriptPath, "--ats", rule.ats_kind, rule.ats_slug, "--json"];
    if (kwArg) args.push("--keyword", kwArg);
    invocations.push({ label: `ats/${rule.ats_kind}/${rule.ats_slug}`, args });
  } else if (rule.mode === "board") {
    const args = [scriptPath, "--board", rule.board || "remotive", "--json", "--max", String(rule.max_items * 2)];
    if (rule.country) args.push("--country", rule.country);
    if (kwArg) args.push("--keyword", kwArg);
    if (rule.recent_days !== undefined) args.push("--recent-days", String(rule.recent_days));
    if (rule.no_agency) args.push("--no-agency");
    invocations.push({ label: `board/${rule.board || "remotive"}`, args });
  }

  const perInvocationCap = Math.max(
    5,
    Math.ceil(rule.max_items / Math.max(1, invocations.length)),
  );
  const errors: string[] = [];

  for (const inv of invocations) {
    if (result.fetched >= rule.max_items) break;
    try {
      const { stdout } = await execFileAsync(pythonBin, inv.args, {
        cwd: path.dirname(scriptPath),
        timeout: 60_000,
        maxBuffer: 24 * 1024 * 1024,
        env: {
          ...process.env,
          PATH: `${path.dirname(pythonBin)}:${process.env.PATH ?? ""}`,
        },
      });

      const jsonStart = stdout.indexOf("{");
      if (jsonStart === -1) {
        throw new Error(`Non-JSON output from Hiring-Radar (${inv.label})`);
      }
      const parsed = HiringRadarEnvelopeSchema.parse(JSON.parse(stdout.slice(jsonStart)));
      const slice = parsed.jobs.slice(0, Math.min(perInvocationCap, rule.max_items - result.fetched));

      for (const rawJob of slice) {
        result.fetched += 1;
        const jobRes = HiringRadarJobSchema.safeParse(rawJob);
        if (!jobRes.success) {
          store.recordDeadletter("hiring_radar", rule.id, rawJob, jobRes.error.message);
          result.deadlettered += 1;
          continue;
        }
        const job = jobRes.data;
        const companyName = job.company || inv.label.split("/").pop() || "Unknown Company";
        const sourceId =
          job.req_id !== null && job.req_id !== undefined && String(job.req_id).trim() !== ""
            ? `${inv.label}:${String(job.req_id)}`
            : `${inv.label}:${shortHash(`${companyName}:${job.title}:${job.url || job.location}`, 12)}`;

        const lead: RawLeadInput = {
          provider: "hiring_radar",
          rule_id: rule.id,
          track: rule.track,
          priority: rule.priority,
          source_job_id: sourceId,
          company: companyName,
          title: job.title,
          city: job.location || job.remote || "unspecified",
          salary: job.comp || "",
          job_type: job.type || "",
          url: job.url || "",
          description: [
            job.dept ? `Department: ${job.dept}` : "",
            job.team ? `Team: ${job.team}` : "",
            job.remote ? `Remote: ${job.remote}` : "",
            job.jd || "",
          ]
            .filter(Boolean)
            .join("\n\n"),
          posted_at: parseFlexibleDate(job.date),
          tags: [inv.label, ...(job.remote ? ["remote"] : [])],
        };

        const outcome = store.ingestLead(lead);
        if (outcome.action === "ingested") result.ingested += 1;
        else if (outcome.action === "cross_merged") result.cross_merged += 1;
        else result.deduped += 1;
      }
    } catch (err) {
      const execErr = err as { stdout?: string; stderr?: string; message?: string };
      const combined = `${execErr.stdout ?? ""}\n${execErr.stderr ?? ""}`;
      // Hiring-Radar exits non-zero with an informational message when 0 jobs match
      if (/无在招岗位|0\s*条|matched.*0|没有匹配/i.test(combined)) {
        continue;
      }
      const detail = (execErr.stderr || execErr.stdout || execErr.message || String(err)).trim();
      errors.push(`${inv.label}: ${detail.slice(0, 180)}`);
    }
  }

  if (errors.length > 0) {
    result.error = errors.join(" ; ");
  }
  result.finished_at = new Date().toISOString();
  store.recordRuleRun(result);
  store.emitActivity({
    type: "ingest",
    provider: "hiring_radar",
    rule_id: rule.id,
    message: `Hiring-Radar [${rule.id}]: fetched ${result.fetched}, ingested ${result.ingested}, cross-merged ${result.cross_merged}, deduped ${result.deduped}${result.error ? ` (warnings: ${result.error})` : ""}`,
  });
  return result;
}
