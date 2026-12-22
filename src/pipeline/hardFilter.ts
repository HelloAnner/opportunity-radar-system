import type { RadarStore } from "../core/store.js";
import type { HardFilterConfig, OpportunityRecord } from "../core/types.js";

export interface HardFilterResult {
  passed: boolean;
  reason?: string;
}

export function evaluateHardFilter(
  rec: OpportunityRecord,
  store: RadarStore,
  ruleFilter?: HardFilterConfig,
): HardFilterResult {
  const fm = rec.frontmatter;
  const blocklist = store.config.loadBlocklist();
  const titleLower = fm.title.toLowerCase();
  const companyLower = fm.company.toLowerCase();
  const descLower = rec.sections.description.toLowerCase();
  const combined = `${companyLower} ${titleLower} ${descLower}`;

  // 1. Muted companies
  if (blocklist.muted_companies.includes(fm.company_norm)) {
    return { passed: false, reason: `hard_filter:muted_company:${fm.company_norm}` };
  }

  // 1.5. Auto-filter patterns learned from prior "不考虑" rejections
  const rejectReason = store.matchesRejectedPattern(fm.company_norm, fm.title_norm);
  if (rejectReason) {
    return { passed: false, reason: rejectReason };
  }

  // 2. Global title exclusions (unless high-priority watchlist_override)
  if (fm.priority !== "watchlist_override") {
    for (const kw of blocklist.title_exclude_keywords) {
      if (kw && titleLower.includes(kw.toLowerCase())) {
        return { passed: false, reason: `hard_filter:title_exclude:${kw}` };
      }
    }
  }

  // 3. Agency / outsourcing / headhunter detection
  const blockAgencies = ruleFilter?.block_agencies ?? true;
  if (blockAgencies) {
    const recruiterLine = rec.sections.description
      .split(/\r?\n/)
      .find((l) => l.startsWith("Recruiter:")) ?? "";
    const agencyTarget = `${companyLower} ${titleLower} ${recruiterLine.toLowerCase()}`;
    for (const kw of blocklist.agency_keywords) {
      if (kw && agencyTarget.includes(kw.toLowerCase())) {
        return { passed: false, reason: `hard_filter:agency:${kw}` };
      }
    }
  }

  // 4. Rule-level excluded job types (e.g. intern)
  if (ruleFilter?.exclude_types?.length) {
    const typeLower = `${fm.job_type} ${fm.title}`.toLowerCase();
    for (const excl of ruleFilter.exclude_types) {
      if (excl && typeLower.includes(excl.toLowerCase())) {
        return { passed: false, reason: `hard_filter:exclude_type:${excl}` };
      }
    }
  }

  // 5. Boss HR activity check
  if (
    ruleFilter?.max_hr_active_days !== undefined &&
    fm.hr_active_days !== undefined &&
    fm.hr_active_days > ruleFilter.max_hr_active_days
  ) {
    return {
      passed: false,
      reason: `hard_filter:hr_inactive_${fm.hr_active_days}d`,
    };
  }

  // 6. Ghost-job sighting age cap
  const maxAge = ruleFilter?.max_posting_age_days ?? 45;
  if (fm.sighting_age_days > maxAge) {
    return {
      passed: false,
      reason: `hard_filter:ghost_age_${fm.sighting_age_days}d`,
    };
  }

  // 7. Salary ceiling check (only drop when salary was actually parsed & max is below floor)
  if (
    ruleFilter?.min_salary_k !== undefined &&
    fm.salary_max_k !== undefined &&
    fm.salary_max_k < ruleFilter.min_salary_k
  ) {
    return {
      passed: false,
      reason: `hard_filter:salary_below_${ruleFilter.min_salary_k}k`,
    };
  }

  // 8. Required keywords (OR match if provided)
  if (ruleFilter?.required_keywords?.length) {
    const matched = ruleFilter.required_keywords.some((kw) =>
      combined.includes(kw.toLowerCase()),
    );
    if (!matched) {
      return { passed: false, reason: "hard_filter:missing_required_keyword" };
    }
  }

  return { passed: true };
}
