import crypto from "node:crypto";
import type { CompanyAliasesConfig } from "./types.js";

/**
 * Tokenize mixed English + Chinese text into word tokens + CJK character bigrams
 * for deterministic 64-bit SimHash computation.
 */
function tokenize(text: string): string[] {
  const cleaned = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

  if (!cleaned) return [];

  const tokens: string[] = [];
  for (const part of cleaned.split(/\s+/)) {
    if (!part) continue;
    // Check for CJK spans and emit 2-char shingles
    if (/[\u4e00-\u9fff]/.test(part)) {
      const chars = Array.from(part);
      if (chars.length === 1) {
        tokens.push(part);
      } else {
        for (let i = 0; i < chars.length - 1; i++) {
          tokens.push(`${chars[i]}${chars[i + 1]}`);
        }
      }
    } else if (part.length >= 2) {
      tokens.push(part);
    }
  }
  return tokens;
}

/**
 * Compute a deterministic 64-bit SimHash as 16-char lowercase hex string.
 */
export function computeSimHash(text: string): string {
  const tokens = tokenize(text);
  if (tokens.length === 0) return "0000000000000000";

  const weights = new Int32Array(64);
  for (const tok of tokens) {
    const hash = crypto.createHash("sha256").update(tok).digest();
    const hi = hash.readUInt32BE(0);
    const lo = hash.readUInt32BE(4);
    for (let bit = 0; bit < 32; bit++) {
      weights[bit] = (weights[bit] ?? 0) + ((hi >>> bit) & 1 ? 1 : -1);
      weights[32 + bit] = (weights[32 + bit] ?? 0) + ((lo >>> bit) & 1 ? 1 : -1);
    }
  }

  let value = 0n;
  for (let bit = 0; bit < 64; bit++) {
    if ((weights[bit] ?? 0) > 0) {
      value |= 1n << BigInt(bit);
    }
  }
  return value.toString(16).padStart(16, "0");
}

export function simHashHammingDistance(hexA: string, hexB: string): number {
  try {
    let xor = BigInt(`0x${hexA || "0"}`) ^ BigInt(`0x${hexB || "0"}`);
    let dist = 0;
    while (xor > 0n) {
      xor &= xor - 1n;
      dist++;
    }
    return dist;
  } catch {
    return 64;
  }
}

export function normalizeText(input: string): string {
  return input
    .toLowerCase()
    .replace(/[\s\-_\/()（）【】\[\],，.。·]+/g, " ")
    .trim();
}

export function normalizeCompany(
  company: string,
  aliasesConfig?: CompanyAliasesConfig,
): string {
  const cleaned = company
    .toLowerCase()
    .replace(/(有限公司|有限责任公司|科技|股份|集团|inc\.?|llc\.?|ltd\.?|corp\.?|pbc)/gi, "")
    .replace(/[\s\-_,.()（）【】]+/g, " ")
    .trim();

  if (aliasesConfig) {
    const rawLower = company.toLowerCase().trim();
    for (const [canonical, variants] of Object.entries(aliasesConfig.aliases)) {
      if (canonical.toLowerCase() === cleaned || canonical.toLowerCase() === rawLower) {
        return canonical;
      }
      for (const variant of variants) {
        const vLower = variant.toLowerCase().trim();
        if (vLower === rawLower || vLower === cleaned || rawLower.includes(vLower)) {
          return canonical;
        }
      }
    }
  }

  return cleaned.replace(/\s+/g, "_") || "unknown_company";
}

export function normalizeTitle(title: string): string {
  return normalizeText(title)
    .replace(/\b(senior|sr|staff|principal|lead|资深|高级|专家)\b/g, (m) => m)
    .replace(/\s+/g, "_") || "untitled_role";
}

export function normalizeCity(city?: string): string {
  if (!city) return "unspecified";
  const c = city.toLowerCase().trim();
  const map: Record<string, string> = {
    杭州: "hangzhou",
    杭州市: "hangzhou",
    上海: "shanghai",
    上海市: "shanghai",
    北京: "beijing",
    北京市: "beijing",
    深圳: "shenzhen",
    深圳市: "shenzhen",
    广州: "guangzhou",
    广州市: "guangzhou",
    苏州: "suzhou",
    成都: "chengdu",
    远程: "remote",
    anywhere: "remote",
    worldwide: "remote",
  };
  for (const [k, v] of Object.entries(map)) {
    if (c.includes(k)) return v;
  }
  return c.replace(/[\s,\/·]+/g, "_").slice(0, 32) || "unspecified";
}

/**
 * Parse rough monthly/annual salary bounds in RMB k/month (best-effort for hard filtering).
 * Recognizes patterns like "35-60K", "40k-70k·15薪", "30-50K*16", "$180k-$220k".
 */
export function parseSalaryBoundsK(salary?: string): {
  minK?: number;
  maxK?: number;
} {
  if (!salary) return {};
  const text = salary.trim();
  // RMB monthly k format e.g. 35-60K or 35k-60k
  const rmbMatch = text.match(/(\d{1,3})\s*[kK]?\s*[-~至]\s*(\d{1,3})\s*[kK]/);
  if (rmbMatch && !text.includes("$")) {
    const a = Number(rmbMatch[1]);
    const b = Number(rmbMatch[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b >= a) {
      return { minK: a, maxK: b };
    }
  }
  // USD annual format e.g. $180k - $240k -> rough RMB k/mo equivalent (~0.6x)
  const usdMatch = text.match(/\$\s*(\d{2,3})\s*[kK]\s*[-~]\s*\$?\s*(\d{2,3})\s*[kK]/);
  if (usdMatch) {
    const a = Math.round(Number(usdMatch[1]) * 0.6);
    const b = Math.round(Number(usdMatch[2]) * 0.6);
    return { minK: a, maxK: b };
  }
  return {};
}

export function shortHash(input: string, len = 10): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, len);
}

export function isSideHustleTrack(track?: string): boolean {
  if (!track) return false;
  const t = track.toLowerCase();
  return t.startsWith("side_hustle") || t.includes("freelance") || t.includes("bounty");
}

export interface ParsedProjectBudget {
  hourlyUsd?: { min: number; max: number };
  fixedUsd?: { min: number; max: number };
  hourlyRmb?: { min: number; max: number };
  dailyRmb?: { min: number; max: number };
  fixedRmb?: { min: number; max: number };
  summary?: string;
}

/**
 * Extracts freelance/side-hustle budgets from titles, salary fields, or descriptions:
 * - Hourly USD: "$50-$90/hr", "$60/hour", "USD 75 / h"
 * - Fixed USD / USDC / Bounty: "$1,500", "$2k-$5k", "1500 USDC", "USD 2000" (ignoring annual salaries like "$150k/yr")
 * - Hourly RMB: "100-500元/时", "300元/小时"
 * - Daily RMB: "500-1500元/天", "800元/日"
 * - Fixed RMB: "¥5000-15000", "预算1.5万", "8k-2w元", "5000元" (excluding /时 /天 /周 /月 rates)
 */
export function parseProjectBudget(raw?: string): ParsedProjectBudget {
  if (!raw) return {};
  const text = raw.replace(/,/g, "");
  const out: ParsedProjectBudget = {};

  // 1. Hourly USD: $50-$80/hr, $60/hr, $50 - $100 / hour, USD 65/h
  const hourlyRange = text.match(
    /(?:\$|usd\s*)(\d{2,4}(?:\.\d+)?)\s*(?:[-~–—]|to)\s*(?:\$|usd\s*)?(\d{2,4}(?:\.\d+)?)\s*(?:\/\s*(?:hr|hour|h)\b|per\s*hour\b)/i,
  );
  if (hourlyRange) {
    const a = Number(hourlyRange[1]);
    const b = Number(hourlyRange[2]);
    if (a >= 5 && b >= a && b <= 1000) {
      out.hourlyUsd = { min: a, max: b };
    }
  } else {
    const hourlySingle = text.match(
      /(?:\$|usd\s*)(\d{2,4}(?:\.\d+)?)\+?\s*(?:\/\s*(?:hr|hour|h)\b|per\s*hour\b)/i,
    );
    if (hourlySingle) {
      const v = Number(hourlySingle[1]);
      if (v >= 5 && v <= 1000) {
        out.hourlyUsd = { min: v, max: v };
      }
    }
  }

  // 2. Fixed USD / USDC (exclude /hr, /yr, /year, annual, /mo)
  const usdCandidates: number[] = [];
  const usdRe =
    /(?:(?:\$|usd\s*)(\d+(?:\.\d+)?)\s*([kK])?(?!\s*(?:\/\s*(?:hr|hour|h|yr|year|mo|month)|per\s*(?:hour|year|month)))|(\d{2,6}(?:\.\d+)?)\s*(?:usdc|usdt|usd)\b)/gi;
  let m: RegExpExecArray | null;
  while ((m = usdRe.exec(text)) !== null) {
    const matchStart = m.index;
    const contextAfter = text.slice(matchStart, matchStart + 40).toLowerCase();
    if (/\/(?:yr|year|mo|month|hr|hour)\b|annual|salary|per\s*(?:year|hour|month)/.test(contextAfter)) {
      continue;
    }
    const base = Number(m[1] ?? m[3]);
    const isK = Boolean(m[2]);
    if (!Number.isFinite(base) || base <= 0) continue;
    const val = isK ? base * 1000 : base;
    // Ignore tiny numbers (< $20) or full-time annual salary bands (> $50,000)
    if (val >= 20 && val <= 50_000) {
      usdCandidates.push(Math.round(val));
    }
  }
  if (usdCandidates.length > 0) {
    out.fixedUsd = {
      min: Math.min(...usdCandidates),
      max: Math.max(...usdCandidates),
    };
  }

  // 3a. Hourly RMB: "100-500元/时", "300元/小时", "¥200/时"
  const rmbHourlyRange = text.match(
    /[¥￥]?\s*(\d{2,5})\s*[-~至–—]\s*[¥￥]?\s*(\d{2,5})\s*(?:元|rmb|块)?\s*\/\s*(?:小时|时|h\b)/i,
  );
  if (rmbHourlyRange) {
    const a = Number(rmbHourlyRange[1]);
    const b = Number(rmbHourlyRange[2]);
    if (a >= 10 && b >= a && b <= 20_000) {
      out.hourlyRmb = { min: a, max: b };
    }
  } else {
    const rmbHourlySingle = text.match(
      /(?:[¥￥]\s*(\d{2,5})|(\d{2,5})\s*(?:元|rmb|块))\s*\/\s*(?:小时|时|h\b)/i,
    );
    if (rmbHourlySingle) {
      const v = Number(rmbHourlySingle[1] ?? rmbHourlySingle[2]);
      if (v >= 10 && v <= 20_000) out.hourlyRmb = { min: v, max: v };
    }
  }

  // 3b. Daily RMB: "300-500元/天", "1500元/日"
  const rmbDailyRange = text.match(
    /[¥￥]?\s*(\d{2,5})\s*[-~至–—]\s*[¥￥]?\s*(\d{2,5})\s*(?:元|rmb|块)?\s*\/\s*(?:天|日|人天)/i,
  );
  if (rmbDailyRange) {
    const a = Number(rmbDailyRange[1]);
    const b = Number(rmbDailyRange[2]);
    if (a >= 50 && b >= a && b <= 50_000) {
      out.dailyRmb = { min: a, max: b };
    }
  } else {
    const rmbDailySingle = text.match(
      /(?:[¥￥]\s*(\d{2,5})|(\d{2,5})\s*(?:元|rmb|块))\s*\/\s*(?:天|日|人天)/i,
    );
    if (rmbDailySingle) {
      const v = Number(rmbDailySingle[1] ?? rmbDailySingle[2]);
      if (v >= 50 && v <= 50_000) out.dailyRmb = { min: v, max: v };
    }
  }

  // 3c. Fixed RMB: ¥5000, ￥1.2万, 预算 8000-15000元, 5000元, 1.5w元 (strictly exclude /时 /天 /周 /月)
  const rmbCandidates: number[] = [];
  const rmbRe =
    /(?:[¥￥]\s*(\d+(?:\.\d+)?)\s*([kKwW万])?|(\d+(?:\.\d+)?)\s*([kKwW万])\s*(?:元|rmb|人民币|块)?(?=\s*(?:[-~至/]|\s|预算|左右|起|封顶|$|[，。,.]))|(\d{3,6})\s*(?:元|rmb|人民币|块))/gi;
  while ((m = rmbRe.exec(text)) !== null) {
    const after = text.slice(m.index, m.index + m[0].length + 10).toLowerCase();
    const snippet = text.slice(Math.max(0, m.index - 8), m.index + m[0].length + 16).toLowerCase();
    // Skip periodic rates: hourly, daily, weekly, monthly, annual
    if (/\/\s*(?:小时|时|天|日|人天|周|月|年|h\b|hr\b|day|mo|yr)|月薪|年薪|时薪|日薪|薪/.test(after) || /月薪|年薪|薪/.test(snippet)) {
      continue;
    }
    let val = 0;
    if (m[1]) {
      const unit = (m[2] ?? "").toLowerCase();
      val = Number(m[1]) * (unit === "w" || unit === "万" ? 10000 : unit === "k" ? 1000 : 1);
    } else if (m[3] && m[4]) {
      // Only treat bare "1.5w" / "8k" as RMB when CJK budget context is nearby (avoid matching English "$5k" or "4k video")
      if (!/[\u4e00-\u9fff]/.test(snippet) || /4k|2k|8k\s*(?:屏|画质|视频)/i.test(snippet)) continue;
      const unit = m[4].toLowerCase();
      val = Number(m[3]) * (unit === "w" || unit === "万" ? 10000 : 1000);
    } else if (m[5]) {
      val = Number(m[5]);
    }
    if (Number.isFinite(val) && val >= 200 && val <= 500_000) {
      rmbCandidates.push(Math.round(val));
    }
  }
  if (rmbCandidates.length > 0) {
    out.fixedRmb = {
      min: Math.min(...rmbCandidates),
      max: Math.max(...rmbCandidates),
    };
  }

  const parts: string[] = [];
  if (out.hourlyUsd) {
    parts.push(
      out.hourlyUsd.min === out.hourlyUsd.max
        ? `$${out.hourlyUsd.min}/hr`
        : `$${out.hourlyUsd.min}-$${out.hourlyUsd.max}/hr`,
    );
  }
  if (out.fixedUsd) {
    parts.push(
      out.fixedUsd.min === out.fixedUsd.max
        ? `$${out.fixedUsd.min} fixed`
        : `$${out.fixedUsd.min}-$${out.fixedUsd.max} fixed`,
    );
  }
  if (out.hourlyRmb) {
    parts.push(
      out.hourlyRmb.min === out.hourlyRmb.max
        ? `¥${out.hourlyRmb.min}/时`
        : `¥${out.hourlyRmb.min}-¥${out.hourlyRmb.max}/时`,
    );
  }
  if (out.dailyRmb) {
    parts.push(
      out.dailyRmb.min === out.dailyRmb.max
        ? `¥${out.dailyRmb.min}/天`
        : `¥${out.dailyRmb.min}-¥${out.dailyRmb.max}/天`,
    );
  }
  if (out.fixedRmb) {
    parts.push(
      out.fixedRmb.min === out.fixedRmb.max
        ? `¥${out.fixedRmb.min}`
        : `¥${out.fixedRmb.min}-¥${out.fixedRmb.max}`,
    );
  }
  if (parts.length > 0) out.summary = parts.join(" · ");
  return out;
}
