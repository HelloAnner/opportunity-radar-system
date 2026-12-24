import { isSideHustleTrack, parseProjectBudget } from "../core/simhash.js";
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

  // 3. Agency / outsourcing / headhunter detection (disabled by default for side-hustle/freelance tracks)
  const isSideHustle = isSideHustleTrack(fm.track);
  const blockAgencies = ruleFilter?.block_agencies ?? !isSideHustle;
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

  // 7. Salary ceiling check (full-time monthly RMB k)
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

  // 7.5. Side-hustle / freelance budget checks (USD hourly/fixed, RMB hourly/fixed; never misclassify hourly/daily as fixed!)
  if (
    ruleFilter?.min_hourly_usd !== undefined ||
    ruleFilter?.min_fixed_usd !== undefined ||
    ruleFilter?.min_hourly_rmb !== undefined ||
    ruleFilter?.min_fixed_rmb !== undefined ||
    ruleFilter?.allow_undisclosed_budget === false
  ) {
    const budget = parseProjectBudget(`${fm.salary} ${fm.title} ${rec.sections.description.slice(0, 1400)}`);
    const hasAnyBudget = Boolean(
      budget.hourlyUsd || budget.fixedUsd || budget.hourlyRmb || budget.dailyRmb || budget.fixedRmb,
    );

    if (!hasAnyBudget && ruleFilter?.allow_undisclosed_budget === false) {
      return { passed: false, reason: "hard_filter:undisclosed_budget" };
    }
    if (
      budget.hourlyUsd &&
      ruleFilter?.min_hourly_usd !== undefined &&
      budget.hourlyUsd.max < ruleFilter.min_hourly_usd
    ) {
      return {
        passed: false,
        reason: `hard_filter:hourly_below_${ruleFilter.min_hourly_usd}usd`,
      };
    }
    if (
      !budget.hourlyUsd &&
      budget.fixedUsd &&
      ruleFilter?.min_fixed_usd !== undefined &&
      budget.fixedUsd.max < ruleFilter.min_fixed_usd
    ) {
      return {
        passed: false,
        reason: `hard_filter:fixed_below_${ruleFilter.min_fixed_usd}usd`,
      };
    }
    if (
      budget.hourlyRmb &&
      ruleFilter?.min_hourly_rmb !== undefined &&
      budget.hourlyRmb.max < ruleFilter.min_hourly_rmb
    ) {
      return {
        passed: false,
        reason: `hard_filter:hourly_below_${ruleFilter.min_hourly_rmb}rmb`,
      };
    }
    if (
      !budget.hourlyUsd &&
      !budget.fixedUsd &&
      !budget.hourlyRmb &&
      !budget.dailyRmb &&
      budget.fixedRmb &&
      ruleFilter?.min_fixed_rmb !== undefined &&
      budget.fixedRmb.max < ruleFilter.min_fixed_rmb
    ) {
      return {
        passed: false,
        reason: `hard_filter:fixed_below_${ruleFilter.min_fixed_rmb}rmb`,
      };
    }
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
