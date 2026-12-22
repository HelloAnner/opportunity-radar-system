import fs from "node:fs";
import path from "node:path";
import nodemailer from "nodemailer";
import type { RadarStore } from "../core/store.js";
import type { OpportunityRecord } from "../core/types.js";
import { callLlmText, resolveLlmConfig } from "../pipeline/llmScorer.js";

export interface ResumeAttachmentInfo {
  filename: string;
  path: string;
  size_bytes: number;
  kind: "pdf" | "docx" | "md" | "other";
}

export function listResumeAttachments(store: RadarStore): ResumeAttachmentInfo[] {
  const results: ResumeAttachmentInfo[] = [];
  const candidates: string[] = [];

  if (fs.existsSync(store.paths.profileDir)) {
    for (const f of fs.readdirSync(store.paths.profileDir)) {
      if (/\.(pdf|docx?|md)$/i.test(f) && !f.toLowerCase().includes("rubric")) {
        candidates.push(path.join(store.paths.profileDir, f));
      }
    }
  }

  const attachDir = path.join(store.paths.profileDir, "attachments");
  if (fs.existsSync(attachDir)) {
    for (const f of fs.readdirSync(attachDir)) {
      const full = path.join(attachDir, f);
      if (fs.statSync(full).isFile()) candidates.push(full);
    }
  }

  for (const full of candidates) {
    const stat = fs.statSync(full);
    const ext = path.extname(full).toLowerCase();
    const kind: ResumeAttachmentInfo["kind"] =
      ext === ".pdf" ? "pdf" : ext.startsWith(".doc") ? "docx" : ext === ".md" ? "md" : "other";
    results.push({
      filename: path.basename(full),
      path: full,
      size_bytes: stat.size,
      kind,
    });
  }

  // Prefer PDF/DOCX resume before fallback cv.md
  const rank = { pdf: 0, docx: 1, other: 2, md: 3 };
  return results.sort((a, b) => rank[a.kind] - rank[b.kind]);
}

export function pickPrimaryResumeAttachment(store: RadarStore): ResumeAttachmentInfo | undefined {
  const list = listResumeAttachments(store);
  return list[0];
}

export function extractEmailFromRecord(rec: OpportunityRecord): string {
  if (rec.frontmatter.contact_email) return rec.frontmatter.contact_email;
  const hay = `${rec.sections.description}\n${rec.sections.dossier}\n${rec.sections.sources}`;
  const match = hay.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  return match?.[0] ?? "";
}

export async function draftApplicationEmail(
  store: RadarStore,
  rec: OpportunityRecord,
  customInstruction?: string,
): Promise<{ to: string; subject: string; body: string; attachment?: ResumeAttachmentInfo }> {
  const fm = rec.frontmatter;
  const to = extractEmailFromRecord(rec);
  const subject = `应聘 ${fm.title} — ${fm.company}`;
  const attachment = pickPrimaryResumeAttachment(store);
  const cv = store.config.loadCv();

  const llmCfg = resolveLlmConfig();
  if (llmCfg.provider !== "none") {
    const systemPrompt =
      "Write a crisp, high-signal, peer-to-peer Chinese job application email body (no subject line, no markdown code fence). Reference concrete strengths from the candidate CV that solve the role's real engineering problems, keep under 220 Chinese characters, polite and direct, and mention the attached resume.";
    const userPrompt = [
      `Company: ${fm.company} | Role: ${fm.title} | City: ${fm.city}`,
      `JD Excerpt:\n${rec.sections.description.slice(0, 1800)}`,
      `Background Dossier:\n${rec.sections.dossier.slice(0, 1200)}`,
      `Candidate CV:\n${cv.slice(0, 1400)}`,
      customInstruction ? `User note/focus: ${customInstruction}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const generated = await callLlmText(systemPrompt, userPrompt, { timeoutMs: 45_000 }).catch(
      () => null,
    );
    if (generated?.trim()) {
      return { to, subject, body: generated.trim(), attachment };
    }
  }

  const fallbackBody = [
    `${fm.company} 招聘团队您好：`,
    "",
    `看到贵司在招「${fm.title}」岗位，与我过往在 AI Agent 运行时、分布式后端及 TypeScript/Python 工程基础设施上的实践高度契合。`,
    customInstruction ? `\n补充说明：${customInstruction}\n` : "",
    "我具备独立从零构建高可用生产系统与自动化工具链的经验，随信附上个人简历，期待有机会进一步交流。",
    "",
    "祝工作顺利！",
  ]
    .filter((l) => l !== "")
    .join("\n");

  return { to, subject, body: fallbackBody, attachment };
}

export async function sendOrSaveApplicationEmail(
  store: RadarStore,
  rec: OpportunityRecord,
  params: { to: string; subject: string; body: string },
): Promise<{
  mode: "smtp" | "outbox_eml";
  outbox_file: string;
  attachment_name?: string;
  message: string;
}> {
  const to = params.to.trim();
  const subject = params.subject.trim() || `应聘 ${rec.frontmatter.title} — ${rec.frontmatter.company}`;
  const body = params.body.trim();
  if (!body) {
    throw new Error("邮件正文不能为空");
  }

  const attachment = pickPrimaryResumeAttachment(store);
  const attachList = attachment
    ? [{ filename: attachment.filename, path: attachment.path }]
    : [];

  const fromAddr = process.env.SMTP_FROM || process.env.SMTP_USER || "candidate@localhost";
  const smtpHost = process.env.SMTP_HOST?.trim();
  const smtpUser = process.env.SMTP_USER?.trim();
  const smtpPass = process.env.SMTP_PASS?.trim();
  const smtpPort = Number(process.env.SMTP_PORT || 465);

  const outboxDir = path.join(store.paths.dataDir, "outbox");
  fs.mkdirSync(outboxDir, { recursive: true });
  const tsSafe = new Date().toISOString().replace(/[:.]/g, "-");
  const emlPath = path.join(outboxDir, `${rec.frontmatter.id}_${tsSafe}.eml`);

  // Always build & archive an RFC-2822 .eml record with the resume attachment under data/outbox/
  const streamTransport = nodemailer.createTransport({
    streamTransport: true,
    newline: "unix",
    buffer: true,
  });
  const built = await streamTransport.sendMail({
    from: fromAddr,
    to: to || "undisclosed-hr@example.com",
    subject,
    text: body,
    attachments: attachList,
  });
  fs.writeFileSync(emlPath, built.message as Buffer);

  let mode: "smtp" | "outbox_eml" = "outbox_eml";
  let resultMsg = `未配置 SMTP，已将含附件「${attachment?.filename ?? "无"}」的 .eml 邮件归档至 data/outbox/`;

  if (smtpHost && smtpUser && smtpPass) {
    if (!to || !to.includes("@")) {
      throw new Error("请填写有效的收件人邮箱地址（To）");
    }
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpPort === 465,
      auth: { user: smtpUser, pass: smtpPass },
    });
    await transporter.sendMail({
      from: fromAddr,
      to,
      subject,
      text: body,
      attachments: attachList,
    });
    mode = "smtp";
    resultMsg = `已通过 SMTP 发送邮件至 ${to}（附件：${attachment?.filename ?? "无"}）`;
  }

  rec.frontmatter.contact_email = to || rec.frontmatter.contact_email;
  rec.frontmatter.email_sent_at = new Date().toISOString();
  store.saveRecord(rec);

  store.appendConversationMessage(rec.frontmatter.id, {
    role: "me",
    channel: "email",
    content: `[${mode === "smtp" ? "已发送邮件" : "已归档邮件(.eml)"} -> ${to || "待填邮箱"}] 主题: ${subject} | 附件: ${attachment?.filename ?? "无"}\n\n${body}`,
  });

  if (rec.frontmatter.stage === "01_queue" || rec.frontmatter.stage === "02_kanban") {
    store.moveToPool(rec.frontmatter.id, "email_outreach");
  }

  store.emitActivity({
    type: "triage",
    opportunity_id: rec.frontmatter.id,
    message: resultMsg,
  });

  return {
    mode,
    outbox_file: emlPath,
    attachment_name: attachment?.filename,
    message: resultMsg,
  };
}
