import type { WebSearchHit } from "./webSearch.js";

export interface ValidatedEvidence {
  markdown: string;
  sourcesMarkdown: string;
  validCitationCount: number;
  strippedHallucinatedRefs: number;
}

/**
 * Enforce Evidence Rules:
 * - Every `[src:N]` reference must point to an actual URL retrieved in this research session.
 * - Any out-of-range citation tag is stripped and flagged as UNVERIFIED.
 */
export function validateAndFormatEvidence(
  dossierBody: string,
  originUrls: string[],
  hits: WebSearchHit[],
): ValidatedEvidence {
  const catalog: Array<{ id: number; label: string; url: string }> = [];
  const seen = new Set<string>();

  for (const u of originUrls) {
    if (u && !seen.has(u)) {
      seen.add(u);
      catalog.push({ id: catalog.length + 1, label: "Original listing", url: u });
    }
  }
  for (const h of hits) {
    if (h.url && !seen.has(h.url)) {
      seen.add(h.url);
      catalog.push({ id: catalog.length + 1, label: h.title, url: h.url });
    }
  }

  const maxId = catalog.length;
  const usedIds = new Set<number>();
  let stripped = 0;

  const sanitized = dossierBody.replace(/\[src:(\d+)\]/g, (_match, numStr: string) => {
    const n = Number(numStr);
    if (Number.isInteger(n) && n >= 1 && n <= maxId) {
      usedIds.add(n);
      return `[src:${n}]`;
    }
    stripped += 1;
    return "[UNVERIFIED]";
  });

  const sourcesLines = catalog.map(
    (item) => `- [src:${item.id}] ${item.label} — ${item.url}`,
  );

  return {
    markdown: sanitized.trim(),
    sourcesMarkdown:
      sourcesLines.length > 0 ? sourcesLines.join("\n") : "_No external sources retrieved._",
    validCitationCount: usedIds.size > 0 ? usedIds.size : catalog.length,
    strippedHallucinatedRefs: stripped,
  };
}
