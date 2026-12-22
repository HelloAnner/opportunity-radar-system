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
