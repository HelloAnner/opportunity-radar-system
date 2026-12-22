import fs from "node:fs";
import path from "node:path";
import type { RadarStore } from "./store.js";
import type { OpportunityRecord, PoolTier } from "./types.js";

export type PoolBucketKey = "target" | "warmup" | "normal" | "active";

export interface PoolBucketCounts {
  all: number;
  target: number;
  warmup: number;
  normal: number;
  active: number;
}

function atomicWriteSync(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

function sourceLabel(rec: OpportunityRecord): string {
  const fm = rec.frontmatter;
  if (
    fm.boss_meta?.source_kind === "chat_inbox" ||
    fm.rule_id.includes("chat") ||
    fm.tags.includes("source:boss_chat_inbox")
  ) {
    return "Boss · 消息";
  }
  if (
    fm.provider === "boss_ego_lite" ||
    fm.provider === "boss_agent_cli" ||
    fm.providers.includes("boss_ego_lite") ||
    fm.providers.includes("boss_agent_cli")
  ) {
    return "Boss · 岗位";
  }
  if (fm.provider === "csv_import") return "CSV 导入";
  if (fm.provider === "url_watch") return "URL / RSS";
  if (fm.provider === "manual") return "手动录入";
  return "官网 / ATS";
}

export function resolveEffectivePoolBucket(rec: OpportunityRecord): PoolBucketKey {
  const fm = rec.frontmatter;
  if (fm.stage === "03_pool" || fm.stage === "04_dossiers") {
    return "active";
  }
  if (fm.pool_tier === "target" || fm.status === "watching") {
    return "target";
  }
  if (fm.pool_tier === "warmup") {
    return "warmup";
  }
  return "normal";
}

const BUCKET_META: Record<PoolBucketKey, { title: string; desc: string }> = {
  target: {
    title: "重点暂存池（Target）",
    desc: "高优先级/稀缺好公司，面试未打磨好前先保护暂存，不触发 3 次拒岗自动屏蔽。",
  },
  warmup: {
    title: "练手候选池（Warmup）",
    desc: "自研真实产品团队或体量次一档的匹配岗位，适合早期优先约面打磨状态与谈薪节奏。",
  },
  normal: {
    title: "普通待选池（Normal）",
    desc: "尚未归入重点或练手池、或避雷/信息待核的待筛选岗位。",
  },
  active: {
    title: "正式跟进池（Active）",
    desc: "已入池推进沟通、投递或进入深度背调的机会（对应 03_pool 与 04_dossiers）。",
  },
};

function renderBucketMarkdown(
  bucket: PoolBucketKey,
  items: OpportunityRecord[],
  updatedAt: string,
): string {
  const meta = BUCKET_META[bucket];
  const sorted = items
    .slice()
    .sort((a, b) => (b.frontmatter.fit_score ?? 0) - (a.frontmatter.fit_score ?? 0));

  const lines = [
    `# ${meta.title}`,
    "",
    `> ${meta.desc}`,
    `> 自动生成时间：${updatedAt} · 共 **${sorted.length}** 条（本文件由系统随机会状态自动同步）`,
    "",
  ];

  if (sorted.length === 0) {
    lines.push("_当前分类暂无机会。_", "");
    return lines.join("\n");
  }

  // Group by source label for quick scanning across Boss / Official ATS / etc.
  const bySource = new Map<string, OpportunityRecord[]>();
  for (const r of sorted) {
    const label = sourceLabel(r);
    const list = bySource.get(label) ?? [];
    list.push(r);
    bySource.set(label, list);
  }

  for (const [src, group] of bySource.entries()) {
    lines.push(`## ${src}（${group.length}）`, "");
    for (const r of group) {
      const fm = r.frontmatter;
      const score = fm.fit_score !== undefined ? `${fm.fit_score}` : "—";
      const nature = fm.company_intel?.nature_tag ? ` · ${fm.company_intel.nature_tag}` : "";
      const sal = fm.salary ? ` · ${fm.salary}` : "";
      const city = fm.city && fm.city !== "unspecified" ? ` · ${fm.city}` : "";
      const realCo = fm.company_intel?.resolved_company && fm.company_intel.resolved_company !== fm.company
        ? `（${fm.company_intel.resolved_company}）`
        : "";
      const rel = `../${fm.stage}/${path.basename(r.filePath)}`;
      const tierBadge = fm.pool_tier ? ` \`${fm.pool_tier}\`` : "";
      lines.push(
        `- **[${score}] ${fm.company}${realCo} — ${fm.title}**${city}${sal}${nature}${tierBadge} · [卡片文件](${rel})`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Rewrites dedicated per-category Markdown manifest files strictly under `data/pool/`:
 * - `data/pool/target.md`
 * - `data/pool/warmup.md`
 * - `data/pool/normal.md`
 * - `data/pool/active.md`
 */
export function syncPoolCategoryFiles(store: RadarStore, poolDir: string): PoolBucketCounts {
  fs.mkdirSync(poolDir, { recursive: true });
  const activeRecords = [
    ...store.listByStage("02_kanban"),
    ...store.listByStage("03_pool"),
    ...store.listByStage("04_dossiers"),
  ];

  const buckets: Record<PoolBucketKey, OpportunityRecord[]> = {
    target: [],
    warmup: [],
    normal: [],
    active: [],
  };

  for (const rec of activeRecords) {
    buckets[resolveEffectivePoolBucket(rec)].push(rec);
  }

  const updatedAt = new Date().toISOString().slice(0, 19).replace("T", " ") + " UTC";
  for (const key of ["target", "warmup", "normal", "active"] as const) {
    const filePath = path.join(poolDir, `${key}.md`);
    atomicWriteSync(filePath, renderBucketMarkdown(key, buckets[key], updatedAt));
  }

  return {
    all: activeRecords.length,
    target: buckets.target.length,
    warmup: buckets.warmup.length,
    normal: buckets.normal.length,
    active: buckets.active.length,
  };
}

export function isPoolTier(val: unknown): val is PoolTier {
  return val === "target" || val === "warmup" || val === "normal" || val === "avoid";
}
