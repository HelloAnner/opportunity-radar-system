import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigManager } from "../src/core/config.js";
import { resolveRadarPaths } from "../src/core/paths.js";
import { syncPoolCategoryFiles } from "../src/core/poolFiles.js";
import { isSideHustleTrack, parseProjectBudget } from "../src/core/simhash.js";
import { RadarStore } from "../src/core/store.js";
import { evaluateHardFilter } from "../src/pipeline/hardFilter.js";
import { cosineSimilarity, processQueue, resolveLlmConfig } from "../src/pipeline/llmScorer.js";
import {
  buildBossDetailUrl,
  buildBossSearchUrl,
  detectBossRiskOrAuthState,
  extractBossChatMessagesAndJob,
  isBossDescriptionTruncated,
  isBossProviderId,
  shouldIncludeBossChatItem,
} from "../src/providers/bossEgoLite.js";
import { parseCsvRecords, runCsvRule } from "../src/providers/csvImport.js";
import {
  decodeHtmlText,
  extractContactEmail,
  isHnClientSeekingFreelancer,
} from "../src/providers/freelanceFeeds.js";
import {
  buildUpworkSearchUrl,
  detectUpworkRiskOrAuthState,
} from "../src/providers/upworkEgoLite.js";
import { classifyCompanyTierHeuristically, CompanyCache } from "../src/research/companyCache.js";
import { draftApplicationEmail, sendOrSaveApplicationEmail } from "../src/research/emailService.js";
import { validateAndFormatEvidence } from "../src/research/evidenceValidator.js";

const tempDirs: string[] = [];

function createTestStore() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "radar-test-"));
  tempDirs.push(tmpRoot);
  fs.mkdirSync(path.join(tmpRoot, "config"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, "profile"), { recursive: true });

  // Copy real configs from project root into isolated temp workspace
  const projectRoot = path.resolve(process.cwd());
  for (const rel of [
    "config/providers.yml",
    "config/provider_packages.yml",
    "config/company_aliases.yml",
    "config/blocklist.yml",
    "profile/cv.md",
    "profile/rubric.yml",
  ]) {
    fs.copyFileSync(path.join(projectRoot, rel), path.join(tmpRoot, rel));
  }

  const paths = resolveRadarPaths({ rootDir: tmpRoot, dataDir: path.join(tmpRoot, "data") });
  const config = new ConfigManager(paths);
  const store = new RadarStore(paths, config);
  return { tmpRoot, paths, config, store };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("File-backed Opportunity Radar Core", () => {
  it("stores all state strictly under data/ with zero database files and hydrates identically", () => {
    const { paths, config, store } = createTestStore();

    const res = store.ingestLead({
      provider: "hiring_radar",
      rule_id: "ats_china_ai_labs",
      track: "active_job_search",
      priority: "high",
      source_job_id: "local/minimax:1001",
      company: "MiniMax",
      title: "Staff AI Agent Runtime Engineer",
      city: "上海",
      salary: "60-90K",
      url: "https://example.com/minimax/1001",
      description: "Build distributed AI Agent runtime, MCP harness, TypeScript and Python tooling.",
    });

    expect(res.action).toBe("ingested");
    const id = res.opportunity!.frontmatter.id;
    expect(fs.existsSync(path.join(paths.stages["01_queue"], `${id}.md`))).toBe(true);

    // Ensure zero SQLite / DB files exist anywhere under data/
    const walkFiles = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const full = path.join(dir, e.name);
        return e.isDirectory() ? walkFiles(full) : [full];
      });
    const allDataFiles = walkFiles(paths.dataDir);
    expect(allDataFiles.some((f) => /\.(db|sqlite|sqlite3)$/i.test(f))).toBe(false);

    // Fresh store instance hydrates identically from disk
    const reloaded = new RadarStore(paths, config);
    expect(reloaded.get(id)?.frontmatter.company_norm).toBe("minimax");
    expect(reloaded.getStageCounts()["01_queue"]).toBe(1);
  });

  it("performs two-key deduplication: hard idempotency + cross-source SimHash merge", () => {
    const { store } = createTestStore();

    const sharedJd =
      "Design and operate our local-first AI Agent runtime, tool isolation harness, TypeScript SDK, and evaluation pipelines for enterprise workflows.";

    const first = store.ingestLead({
      provider: "hiring_radar",
      rule_id: "ats_china_ai_labs",
      track: "active_job_search",
      priority: "high",
      source_job_id: "feishu:abc",
      company: "MiniMax",
      title: "Staff AI Agent Runtime Engineer",
      city: "Shanghai",
      url: "https://feishu.example.com/abc",
      description: sharedJd,
    });
    expect(first.action).toBe("ingested");

    // Same provider + same ID -> deduped
    const dup = store.ingestLead({
      provider: "hiring_radar",
      rule_id: "ats_china_ai_labs",
      track: "active_job_search",
      priority: "high",
      source_job_id: "feishu:abc",
      company: "MiniMax",
      title: "Staff AI Agent Runtime Engineer",
      city: "Shanghai",
      url: "https://feishu.example.com/abc",
      description: sharedJd,
    });
    expect(dup.action).toBe("deduped");

    // Different provider + Chinese subsidiary legal name alias + matching JD -> cross-source merge!
    const cross = store.ingestLead({
      provider: "boss_agent_cli",
      rule_id: "boss_ai_agent_tier1",
      track: "active_job_search",
      priority: "high",
      source_job_id: "boss:xyz99",
      company: "上海稀宇科技有限公司",
      title: "Staff AI Agent Runtime Engineer",
      city: "上海",
      url: "https://www.zhipin.com/job_detail/xyz99.html",
      description: sharedJd,
    });
    expect(cross.action).toBe("cross_merged");
    expect(cross.opportunity!.frontmatter.providers).toEqual(["hiring_radar", "boss_agent_cli"]);
    expect(cross.opportunity!.frontmatter.alternate_urls).toContain(
      "https://www.zhipin.com/job_detail/xyz99.html",
    );
  });

  it("applies zero-token hard filter, scores surviving leads into 02_kanban, and suppresses 90d drops", async () => {
    const { store } = createTestStore();

    // Should be rejected by zero-token hard filter (agency)
    store.ingestLead({
      provider: "boss_agent_cli",
      rule_id: "boss_ai_agent_tier1",
      track: "active_job_search",
      priority: "normal",
      source_job_id: "boss:agency1",
      company: "某某人力外包有限公司",
      title: "AI Agent Engineer",
      city: "Hangzhou",
      description: "驻场外包岗位",
    });

    // Should pass hard filter & score into 02_kanban
    const good = store.ingestLead({
      provider: "hiring_radar",
      rule_id: "ats_china_ai_labs",
      track: "active_job_search",
      priority: "high",
      source_job_id: "hr:good1",
      company: "Moonshot AI",
      title: "Staff AI Agent Infra Engineer",
      city: "Beijing",
      salary: "60-90K",
      description: "Build LLM Agent runtime, MCP tools, TypeScript & Python platform infrastructure.",
    });

    const report = await processQueue(store);
    expect(report.hard_filtered_out).toBe(1);
    expect(report.promoted_to_kanban).toBe(1);

    const id = good.opportunity!.frontmatter.id;
    expect(store.get(id)?.frontmatter.stage).toBe("02_kanban");

    // Human edits notes, approves to pool, then drops & checks 90-day suppression
    store.updateHumanNotes(id, { human_notes: "Strong team fit, ping referral", tags: ["tier1"] });
    expect(store.get(id)?.sections.human_notes).toContain("Strong team fit");

    store.moveToPool(id, "test");
    expect(store.get(id)?.frontmatter.stage).toBe("03_pool");

    store.dropOpportunity(id, "not_now", "test");
    expect(store.get(id)?.frontmatter.stage).toBe("99_archive");

    // Re-ingesting same hard_key is suppressed for 90 days
    const retry = store.ingestLead({
      provider: "hiring_radar",
      rule_id: "ats_china_ai_labs",
      track: "active_job_search",
      priority: "high",
      source_job_id: "hr:good1",
      company: "Moonshot AI",
      title: "Staff AI Agent Infra Engineer",
      city: "Beijing",
      description: "Duplicate attempt",
    });
    expect(retry.action).toBe("suppressed");
  });

  it("parses RFC-4180 CSVs cleanly and imports rows from data/inputs/csv/", async () => {
    const { paths, store } = createTestStore();
    const csv = [
      'Company,Role,Location,Salary,Link,Notes',
      '"Acme AI, Inc.","Principal Agent Engineer",Remote,"$220k-$260k",https://acme.ai/jobs/1,"Great team, strong TypeScript + LLM infra"',
    ].join("\n");

    const parsed = parseCsvRecords(csv);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.Company).toBe("Acme AI, Inc.");

    fs.writeFileSync(path.join(paths.csvInputDir, "referrals.csv"), csv, "utf8");
    const rule = store.config.loadProvidersConfig().providers.csv_import.rules[0]!;
    const runRes = await runCsvRule(rule, store);
    expect(runRes.ingested).toBe(1);
  });

  it("enforces evidence rules by stripping hallucinated citation indices", () => {
    const res = validateAndFormatEvidence(
      "Series B raised [src:2]. Fake salary claim [src:99]. Origin [src:1].",
      ["https://company.example.com/job/1"],
      [
        {
          title: "Company raises Series B",
          url: "https://news.example.com/series-b",
          snippet: "$50M Series B",
          query: "company funding",
        },
      ],
    );
    expect(res.markdown).toContain("[src:2]");
    expect(res.markdown).toContain("[UNVERIFIED]");
    expect(res.strippedHallucinatedRefs).toBe(1);
    expect(res.sourcesMarkdown).toContain("https://news.example.com/series-b");
  });

  it("persists multi-turn conversation history in Markdown and auto-filters rejected patterns", async () => {
    const { paths, config, store } = createTestStore();

    const first = store.ingestLead({
      provider: "boss_agent_cli",
      rule_id: "boss_ai_agent_tier1",
      track: "active_job_search",
      priority: "high",
      source_job_id: "boss:chat1",
      company: "ByteDance",
      title: "Staff Agent Engineer",
      city: "Beijing",
      description: "Build AI Agent harness and TypeScript runtime.",
    });
    const id = first.opportunity!.frontmatter.id;

    store.appendConversationMessage(id, {
      role: "recruiter",
      channel: "boss",
      content: "你好，看到你的经历很匹配，方便聊聊吗？",
    });
    store.appendConversationMessage(id, {
      role: "me",
      channel: "boss",
      content: "你好，请问这个岗位主要负责哪条 Agent 产品线？",
    });

    // Reload from disk and verify multi-turn conversation survives 100% losslessly
    const reloaded = new RadarStore(paths, config);
    const msgs = reloaded.get(id)?.sections.conversation ?? [];
    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.role).toBe("recruiter");
    expect(msgs[1]?.content).toContain("Agent 产品线");

    // Reject a different role -> future similar role from another source is auto-filtered
    const unwanted = reloaded.ingestLead({
      provider: "hiring_radar",
      rule_id: "ats_china_ai_labs",
      track: "active_job_search",
      priority: "normal",
      source_job_id: "hr:unwanted1",
      company: "SomeCo",
      title: "Legacy ERP Support",
      city: "Shanghai",
      description: "Maintain legacy ERP tickets.",
    });
    reloaded.rejectOpportunity(unwanted.opportunity!.frontmatter.id);

    // Same (company, title) coming from a fresh source ID gets auto-filtered in processQueue
    reloaded.ingestLead({
      provider: "boss_agent_cli",
      rule_id: "boss_ai_agent_tier1",
      track: "active_job_search",
      priority: "normal",
      source_job_id: "boss:unwanted2",
      company: "SomeCo",
      title: "Legacy ERP Support",
      city: "Shanghai",
      description: "Maintain legacy ERP tickets.",
    });
    const queueReport = await processQueue(reloaded);
    expect(queueReport.hard_filtered_out).toBeGreaterThanOrEqual(1);
  });

  it("persists boss_meta and drafts/archives email with resume attachment cleanly under data/outbox", async () => {
    const { paths, config, store } = createTestStore();

    // 1. Boss lead preserves boss_meta across reload
    const bossLead = store.ingestLead({
      provider: "boss_agent_cli",
      rule_id: "boss_ai_agent_tier1",
      track: "active_job_search",
      priority: "high",
      source_job_id: "boss:meta_job_1",
      company: "Kimi / Moonshot",
      title: "Agent Platform Architect",
      city: "Beijing",
      description: "Design multi-agent runtime and tool execution sandbox.",
      boss_meta: {
        job_id: "job_xyz",
        security_id: "sec_abc",
        lid: "lid_123",
        boss_name: "李先生",
        boss_title: "技术总监",
        greeted: false,
      },
    });
    const bossId = bossLead.opportunity!.frontmatter.id;
    const reloaded = new RadarStore(paths, config);
    expect(reloaded.get(bossId)?.frontmatter.boss_meta?.security_id).toBe("sec_abc");
    expect(reloaded.get(bossId)?.frontmatter.boss_meta?.boss_name).toBe("李先生");

    // 2. Official JD lead extracts contact_email and archives RFC-2822 .eml with cv.md attachment
    const officialLead = reloaded.ingestLead({
      provider: "hiring_radar",
      rule_id: "ats_china_ai_labs",
      track: "active_job_search",
      priority: "high",
      source_job_id: "official:job_email_1",
      company: "DeepSeek",
      title: "AI Systems Engineer",
      city: "Hangzhou",
      url: "https://jobs.deepseek.example/1",
      description: "Build high-throughput inference and Agent systems. Send resume to hr@deepseek.example.",
    });
    const officialId = officialLead.opportunity!.frontmatter.id;
    const rec = reloaded.get(officialId)!;
    expect(rec.frontmatter.contact_email).toBe("hr@deepseek.example");

    const draft = await draftApplicationEmail(reloaded, rec, "Highlight Agent runtime work");
    expect(draft.to).toBe("hr@deepseek.example");
    expect(draft.subject).toContain("DeepSeek");
    expect(draft.attachment?.filename).toBe("cv.md");

    // Ensure local test runs in outbox_eml mode without touching any external SMTP server
    const prevSmtp = {
      SMTP_HOST: process.env.SMTP_HOST,
      SMTP_USER: process.env.SMTP_USER,
      SMTP_PASS: process.env.SMTP_PASS,
    };
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    try {
      const sent = await sendOrSaveApplicationEmail(reloaded, rec, {
        to: draft.to,
        subject: draft.subject,
        body: draft.body,
      });
      expect(sent.mode).toBe("outbox_eml");
      expect(sent.attachment_name).toBe("cv.md");
      expect(fs.existsSync(sent.outbox_file)).toBe(true);
      const emlRaw = fs.readFileSync(sent.outbox_file, "utf8");
      expect(emlRaw).toContain("hr@deepseek.example");
      expect(emlRaw).toContain("cv.md");

      const reloadedAfterSend = new RadarStore(paths, config);
      const updated = reloadedAfterSend.get(officialId)!;
      expect(updated.frontmatter.stage).toBe("03_pool");
      expect(updated.frontmatter.email_sent_at).toBeTruthy();
      expect(updated.sections.conversation.at(-1)?.channel).toBe("email");

      // Zero DB files under data/
      const walkFiles = (dir: string): string[] =>
        fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
          const full = path.join(dir, e.name);
          return e.isDirectory() ? walkFiles(full) : [full];
        });
      expect(walkFiles(paths.dataDir).some((f) => /\.(db|sqlite|sqlite3)$/i.test(f))).toBe(false);
    } finally {
      if (prevSmtp.SMTP_HOST !== undefined) process.env.SMTP_HOST = prevSmtp.SMTP_HOST;
      if (prevSmtp.SMTP_USER !== undefined) process.env.SMTP_USER = prevSmtp.SMTP_USER;
      if (prevSmtp.SMTP_PASS !== undefined) process.env.SMTP_PASS = prevSmtp.SMTP_PASS;
    }
  });

  it("resolves DashScope qwen4-max config over ambient DeepSeek defaults and computes cosine similarity", () => {
    const keys = [
      "DASHSCOPE_API_KEY",
      "DASHSCOPE_BASE_URL",
      "DASHSCOPE_MODEL",
      "LLM_API_KEY",
      "LLM_BASE_URL",
      "LLM_MODEL",
      "LLM_MODEL_NAME",
      "LLM_EMBEDDING_MODEL",
    ] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      process.env.DASHSCOPE_API_KEY = "sk-test-dashscope";
      process.env.LLM_API_KEY = "sk-test-deepseek";
      process.env.LLM_BASE_URL = "https://api.deepseek.com/v1";
      process.env.LLM_MODEL_NAME = "deepseek-chat";
      delete process.env.LLM_MODEL;
      delete process.env.LLM_EMBEDDING_MODEL;

      const cfg = resolveLlmConfig();
      expect(cfg.provider).toBe("openai");
      expect(cfg.apiKey).toBe("sk-test-dashscope");
      expect(cfg.baseUrl).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1");
      expect(cfg.model).toBe("qwen4-max");
      expect(cfg.embeddingModel).toBe("qwen3.7-text-embedding-flash");

      expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 5);
      expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 5);
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it("supports Boss chat_inbox unread scanning, jobDesc extraction, and history preservation", async () => {
    const { paths, config, store } = createTestStore();

    // 1. Validate providers.yml has both search and chat_inbox Boss rules under boss_ego_lite
    const bossRules = store.config.loadProvidersConfig().providers.boss_ego_lite.rules;
    const searchRule = bossRules.find((r) => r.source_mode === "search");
    const chatUnreadRule = bossRules.find((r) => r.id === "boss_chat_unread");
    expect(searchRule).toBeTruthy();
    expect(chatUnreadRule?.source_mode).toBe("chat_inbox");
    expect(chatUnreadRule?.chat_filter?.awaiting_reply).toBe(true);
    expect(chatUnreadRule?.chat_filter?.unread_only).toBe(false);
    expect(chatUnreadRule?.hard_filter?.block_agencies).toBe(false);

    // 2. Filter behavior: unread_only keeps unread > 0 only; awaiting_reply also keeps lastMessageInfo.fromId === uid; recent mode allows read Boss greetings
    expect(
      shouldIncludeBossChatItem(
        { unread: 0, initiated_by: "对方主动", last_msg: "有兴趣聊聊吗" },
        { unread_only: true, initiated_by: "all", sync_history: true, max_history_sync: 12 },
      ),
    ).toBe(false);
    expect(
      shouldIncludeBossChatItem(
        { unread: 2, initiated_by: "对方主动", last_msg: "看到您的简历很匹配" },
        { unread_only: true, initiated_by: "all", sync_history: true, max_history_sync: 12 },
      ),
    ).toBe(true);
    expect(
      shouldIncludeBossChatItem(
        {
          uid: 28621472,
          unread: 0,
          initiated_by: "对方主动",
          last_msg: "有兴趣聊聊吗",
          raw: { lastMessageInfo: { fromId: 28621472, toId: 602194252 } },
        },
        { unread_only: false, awaiting_reply: true, initiated_by: "all", sync_history: true, max_history_sync: 12 },
      ),
    ).toBe(true);
    expect(
      shouldIncludeBossChatItem(
        {
          uid: 784322390,
          unread: 0,
          initiated_by: "我主动",
          last_msg: "你好，已发简历",
          raw: { lastMessageInfo: { fromId: 602194252, toId: 784322390 } },
        },
        { unread_only: false, awaiting_reply: true, initiated_by: "all", sync_history: true, max_history_sync: 12 },
      ),
    ).toBe(false);
    expect(
      shouldIncludeBossChatItem(
        { unread: 0, initiated_by: "对方主动", last_msg: "之前发过岗位给你" },
        { unread_only: false, initiated_by: "boss", sync_history: true, max_history_sync: 12 },
      ),
    ).toBe(true);

    // 3. Extract multi-turn dialogue ("我" vs recruiter) + embedded jobDesc card
    const extracted = extractBossChatMessagesAndJob([
      {
        from: "周女士",
        type: "招呼",
        text: "",
        timestamp: 1797587362179,
        body: {
          jobDesc: {
            title: "端侧智能体运行时架构师",
            company: "蚂蚁灵波智能",
            city: "上海 浦东新区",
            salary: "50-80K",
            content: "负责端侧智能体 MCP/Skill 运行时设计。",
            bottomText: "12月18日 向你发起的沟通",
            url: "bosszp://bosszhipin.app/openwith?type=jobview&jid=595955776&securityId=jobSec123",
          },
        },
      },
      { from: "我", type: "文本", text: "你好，方便发下团队技术栈吗？", timestamp: 1797587400000 },
      { from: "周女士", type: "文本", text: "好的，这边主要自研端侧 Agent 框架", timestamp: 1797587500000 },
    ]);

    expect(extracted.jobDesc?.title).toBe("端侧智能体运行时架构师");
    expect(extracted.jobDesc?.jobSecurityId).toBe("jobSec123");
    expect(extracted.messages).toHaveLength(3);
    expect(extracted.messages[0]?.role).toBe("recruiter");
    expect(extracted.messages[1]?.role).toBe("me");
    expect(extracted.messages[2]?.role).toBe("recruiter");

    // 4. Ingest as boss_chat_unread card (headhunter tag + watchlist_override) -> promoted cleanly into 02_kanban
    const first = store.ingestLead({
      provider: "boss_agent_cli",
      rule_id: "boss_chat_unread",
      track: "active_job_search",
      priority: "watchlist_override",
      source_job_id: "job_chat_595955776",
      company: "蚂蚁灵波智能 (BOSS直聘猎头)",
      title: extracted.jobDesc!.title!,
      city: extracted.jobDesc!.city!,
      salary: extracted.jobDesc!.salary!,
      description: `Recruiter: 周女士 · 猎头顾问\n\n${extracted.jobDesc!.content!}`,
      initial_conversation: extracted.messages,
      boss_meta: {
        source_kind: "chat_inbox",
        friend_uid: "603845474",
        unread_count: 1,
        initiated_by: "对方主动",
      },
    });
    expect(first.action).toBe("ingested");
    const id = first.opportunity!.frontmatter.id;

    const report = await processQueue(store);
    expect(report.promoted_to_kanban).toBe(1);

    const reloaded = new RadarStore(paths, config);
    const saved = reloaded.get(id)!;
    expect(saved.frontmatter.stage).toBe("02_kanban");
    expect(saved.frontmatter.boss_meta?.source_kind).toBe("chat_inbox");
    expect(saved.frontmatter.boss_meta?.initiated_by_en).toBe("Boss Initiated");
    expect(saved.frontmatter.city_en).toContain("Shanghai");
    expect(saved.sections.conversation).toHaveLength(3);

    // 5. Re-ingest same chat with a newly arrived unread reply -> deduped & conversation incremented cleanly
    const update = reloaded.ingestLead({
      provider: "boss_agent_cli",
      rule_id: "boss_chat_unread",
      track: "active_job_search",
      priority: "watchlist_override",
      source_job_id: "job_chat_595955776",
      company: "蚂蚁灵波智能 (BOSS直聘猎头)",
      title: extracted.jobDesc!.title!,
      initial_conversation: [
        ...extracted.messages,
        { role: "recruiter", channel: "boss", content: "方便加个微信发详细 JD 吗？" },
      ],
      boss_meta: { unread_count: 2 },
    });
    expect(update.action).toBe("deduped");
    expect(reloaded.get(id)?.sections.conversation).toHaveLength(4);
    expect(reloaded.get(id)?.frontmatter.boss_meta?.unread_count).toBe(2);

    // 6. Verify English structured frontmatter fields round-trip losslessly
    saved.frontmatter.company_en = "Ant Lingbo AI";
    saved.frontmatter.title_en = "Edge Agent Runtime Architect";
    saved.frontmatter.city_en = "Shanghai";
    reloaded.saveRecord(saved);
    const reloadedEn = new RadarStore(paths, config);
    expect(reloadedEn.get(id)?.frontmatter.company_en).toBe("Ant Lingbo AI");
    expect(reloadedEn.get(id)?.frontmatter.title_en).toBe("Edge Agent Runtime Architect");
    expect(reloadedEn.get(id)?.frontmatter.city_en).toBe("Shanghai");
  });

  it("detects truncated Boss preview JDs and round-trips structured company_intel", () => {
    expect(isBossDescriptionTruncated("岗位职责\n1. 负责端侧智能体架构设计。\n岗位要求\n1. ...")).toBe(true);
    expect(isBossDescriptionTruncated("福利：五险一金, 带薪年假")).toBe(true);
    const full =
      "岗位描述\n" +
      "1. 负责端侧智能体运行时架构设计与多芯片平台适配层定义，保障核心系统软件跨平台复用。\n".repeat(4) +
      "岗位要求\n1. 计算机或相关专业本科及以上学历，8年以上系统研发经验。\n2. 深入理解 Linux/RTOS 系统架构，具备大型智能硬件系统架构落地经验。";
    expect(isBossDescriptionTruncated(full)).toBe(false);

    const { paths, config, store } = createTestStore();
    const res = store.ingestLead({
      provider: "boss_agent_cli",
      rule_id: "boss_chat_unread",
      track: "active_job_search",
      priority: "watchlist_override",
      source_job_id: "job_intel_test",
      company: "某中型人工智能公司",
      title: "可穿戴智能硬件技术架构师",
      description: full,
    });
    const rec = res.opportunity!;
    rec.frontmatter.company_intel = {
      resolved_company: "上海蚂蚁灵波科技有限公司（Robbyant）",
      nature_tag: "科技集团子公司",
      nature: "蚂蚁集团旗下具身智能子公司。",
      status_tag: "增资扩张中",
      status: "2026年注册资本增至2亿元。",
      reputation_tag: "技术导向",
      reputation: "集团资源背书强，处于早期商业化阶段。",
      trend_tag: "战略加码",
      future_trend: "依托蚂蚁生态推进多场景落地。",
      evaluated_at: "2026-12-21T12:00:00.000Z",
      search_mode: "dashscope_web_search",
    };
    store.saveRecord(rec);

    const reloaded = new RadarStore(paths, config);
    const ci = reloaded.get(rec.frontmatter.id)?.frontmatter.company_intel;
    expect(ci?.resolved_company).toBe("上海蚂蚁灵波科技有限公司（Robbyant）");
    expect(ci?.nature_tag).toBe("科技集团子公司");
    expect(ci?.status_tag).toBe("增资扩张中");
    expect(ci?.reputation_tag).toBe("技术导向");
    expect(ci?.trend_tag).toBe("战略加码");
    expect(ci?.search_mode).toBe("dashscope_web_search");
  });

  it("caches company intel incrementally under data/companies/ and skips anonymous placeholders", () => {
    const { paths, config, store } = createTestStore();
    const cache = new CompanyCache(paths.companiesDir, () => config.loadAliases());

    // 1. Anonymous / headhunter mask must NOT pollute shared cache
    const skipped = cache.upsertFromResearch({
      rawCompany: "上海某大型零售公司",
      intel: {
        resolved_company: "未公开/待核实",
        nature_tag: "猎头代招",
        nature: "未知甲方",
        search_mode: "dashscope_web_search",
      },
    });
    expect(skipped).toBeNull();
    expect(cache.getStats().companies_cached).toBe(0);

    // 2. Real company saves under data/companies/ and matches aliases
    const first = cache.upsertFromResearch({
      rawCompany: "阿里巴巴集团",
      extraAliases: ["Alibaba Group"],
      intel: {
        resolved_company: "阿里巴巴集团（ATH事业群）",
        nature_tag: "上市大厂",
        nature: "大型互联网上市公司。",
        status_tag: "组织整合中",
        reputation_tag: "风评两极",
        trend_tag: "战略加码",
        evaluated_at: "2026-12-21T12:00:00.000Z",
        search_mode: "dashscope_web_search",
      },
      sources: [{ title: "Src 1", url: "https://example.com/1" }],
    });
    expect(first).not.toBeNull();
    expect(first!.filePath.startsWith(paths.companiesDir)).toBe(true);
    expect(fs.existsSync(first!.filePath)).toBe(true);

    // 3. Second opportunity at same company hits cache with zero external search
    const secondLead = store.ingestLead({
      provider: "boss_agent_cli",
      rule_id: "boss_ai_agent_tier1",
      track: "active_job_search",
      priority: "high",
      source_job_id: "ali_job_2",
      company: "阿里巴巴",
      title: "Agent Architect",
      description: "Build Agent runtime.",
    }).opportunity!;
    const hit = cache.lookupForOpportunity(secondLead);
    expect(hit).toBeTruthy();
    expect(cache.isFresh(hit!)).toBe(true);
    cache.recordHit(hit!.frontmatter.company_key, ["阿里巴巴"]);
    expect(cache.getStats().total_cache_hits_saved).toBe(1);

    // 4. Incremental update preserves earlier sources and appends history
    const updated = cache.upsertFromResearch({
      rawCompany: "阿里巴巴集团",
      intel: {
        resolved_company: "阿里巴巴集团（ATH事业群）",
        nature_tag: "上市大厂",
        status_tag: "稳健增长",
        evaluated_at: "2026-12-22T12:00:00.000Z",
        search_mode: "dashscope_web_search",
      },
      sources: [{ title: "Src 2", url: "https://example.com/2" }],
      reason: "手动强制刷新",
    });
    expect(updated?.frontmatter.sources).toHaveLength(2);
    expect(updated?.frontmatter.search_count).toBe(2);
    expect(updated?.history).toHaveLength(2);

    // 5. Reload from disk confirms persistence (zero DB)
    const reloaded = new CompanyCache(paths.companiesDir, () => config.loadAliases());
    expect(reloaded.getStats().companies_cached).toBe(1);
    expect(reloaded.lookupByName("Alibaba Group")?.frontmatter.sources).toHaveLength(2);
  });

  it("classifies pool tiers, writes separate data/pool/*.md files, and protects target companies from 3-strike auto-block", () => {
    expect(classifyCompanyTierHeuristically({ canonical_name: "阿里巴巴集团", nature_tag: "上市大厂新事业部", nature: "自研平台，非外包交付，避免沦为高级外包" }).tier).toBe("target");
    expect(classifyCompanyTierHeuristically({ canonical_name: "知末", nature_tag: "垂直设计平台", nature: "自研平台，并非外包" }).tier).toBe("warmup");
    expect(classifyCompanyTierHeuristically({ canonical_name: "中电金信", nature_tag: "央企金融IT子公司", nature: "银行驻场外包" }).tier).toBe("avoid");

    const { paths, config, store } = createTestStore();
    const t1 = store.ingestLead({ provider: "boss_agent_cli", rule_id: "r1", track: "active_job_search", priority: "high", source_job_id: "t1", company: "MiniMax", title: "Agent 1" }).opportunity!;
    const t2 = store.ingestLead({ provider: "boss_agent_cli", rule_id: "r1", track: "active_job_search", priority: "high", source_job_id: "t2", company: "MiniMax", title: "Agent 2" }).opportunity!;
    const t3 = store.ingestLead({ provider: "boss_agent_cli", rule_id: "r1", track: "active_job_search", priority: "high", source_job_id: "t3", company: "MiniMax", title: "Agent 3" }).opportunity!;
    const w1 = store.ingestLead({ provider: "hiring_radar", rule_id: "r2", track: "active_job_search", priority: "normal", source_job_id: "w1", company: "知末", title: "AI Dev" }).opportunity!;

    for (const r of [t1, t2, t3, w1]) store.promoteToKanban(r.frontmatter.id, "test");
    store.markPoolTier(t1.frontmatter.id, "target", "test");
    store.markPoolTier(w1.frontmatter.id, "warmup", "test");

    const counts = syncPoolCategoryFiles(store, paths.poolDir);
    expect(counts.target).toBe(1);
    expect(counts.warmup).toBe(1);
    expect(fs.existsSync(path.join(paths.poolDir, "target.md"))).toBe(true);
    expect(fs.existsSync(path.join(paths.poolDir, "warmup.md"))).toBe(true);
    expect(fs.existsSync(path.join(paths.poolDir, "normal.md"))).toBe(true);
    expect(fs.existsSync(path.join(paths.poolDir, "active.md"))).toBe(true);
    expect(fs.readFileSync(path.join(paths.poolDir, "target.md"), "utf8")).toContain("MiniMax");
    expect(fs.readFileSync(path.join(paths.poolDir, "warmup.md"), "utf8")).toContain("知末");

    // Reject 3 roles at a protected target company -> must NOT auto-block the entire company
    store.rejectOpportunity(t1.frontmatter.id, { protectCompany: true });
    store.rejectOpportunity(t2.frontmatter.id, { protectCompany: true });
    store.rejectOpportunity(t3.frontmatter.id, { protectCompany: true });
    expect(config.loadBlocklist().muted_companies).not.toContain("minimax");
    expect(store.get(t3.frontmatter.id)?.frontmatter.archive_reason).toContain("target_company_protected");
  });

  it("builds Boss Ego Lite URLs, detects auth/risk walls without bypassing, and keeps legacy provider alias", () => {
    expect(buildBossSearchUrl({ query: "AI Agent", city: "杭州" })).toBe(
      "https://www.zhipin.com/web/geek/jobs?query=AI+Agent&city=101210100",
    );
    expect(buildBossDetailUrl("abc123", "sec+1")).toBe(
      "https://www.zhipin.com/job_detail/abc123.html?securityId=sec%2B1",
    );
    expect(isBossProviderId("boss_ego_lite")).toBe(true);
    expect(isBossProviderId("boss_agent_cli")).toBe(true);
    expect(isBossProviderId("hiring_radar")).toBe(false);

    expect(detectBossRiskOrAuthState({ url: "https://www.zhipin.com/web/user/?ka=header-login" })).toMatchObject({
      blocked: true,
      code: "AUTH_REQUIRED",
    });
    expect(detectBossRiskOrAuthState({ url: "https://www.zhipin.com/web/geek/job", text: "请进行安全验证后继续" })).toMatchObject({
      blocked: true,
      code: "CAPTCHA_REQUIRED",
    });
    expect(detectBossRiskOrAuthState({ url: "https://www.zhipin.com/web/geek/job", text: "当前环境存在风险，请稍后再试" })).toMatchObject({
      blocked: true,
      code: "ENVIRONMENT_RISK",
    });
    expect(detectBossRiskOrAuthState({ url: "https://www.zhipin.com/web/geek/job", title: "AI Agent招聘-BOSS直聘", text: "杭州 35-55K" })).toEqual({
      blocked: false,
    });
  });

  it("parses side-hustle budgets, applies freelance hard filters without agency false positives, and checks HN/Upwork helpers", () => {
    expect(isSideHustleTrack("side_hustle_global")).toBe(true);
    expect(isSideHustleTrack("side_hustle_cn")).toBe(true);
    expect(isSideHustleTrack("active_job_search")).toBe(false);

    expect(parseProjectBudget("Hourly: $55-$85/hr for AI Agent build")).toMatchObject({
      hourlyUsd: { min: 55, max: 85 },
    });
    expect(parseProjectBudget("Fixed price $2,500 or 1500 USDC bounty")).toMatchObject({
      fixedUsd: { min: 1500, max: 2500 },
    });
    expect(parseProjectBudget("项目外包 预算¥8000-1.5万")).toMatchObject({
      fixedRmb: { min: 8000, max: 15000 },
    });
    // Hourly/daily RMB rates must NOT be misclassified as fixed RMB budgets
    const hourlyRmbParsed = parseProjectBudget("100-500元/时");
    expect(hourlyRmbParsed.hourlyRmb).toEqual({ min: 100, max: 500 });
    expect(hourlyRmbParsed.fixedRmb).toBeUndefined();
    const dailyRmbParsed = parseProjectBudget("300-500元/天");
    expect(dailyRmbParsed.dailyRmb).toEqual({ min: 300, max: 500 });
    expect(dailyRmbParsed.fixedRmb).toBeUndefined();
    // Annual full-time salary should NOT be mistaken for a fixed project budget
    expect(parseProjectBudget("$180k/yr full-time salary").fixedUsd).toBeUndefined();

    // HN client vs freelancer filter
    expect(isHnClientSeekingFreelancer("SEEKING WORK | Remote | Senior Engineer available")).toBe(false);
    expect(isHnClientSeekingFreelancer("SEEKING FREELANCER | Remote | Need TypeScript AI Agent workflow builder")).toBe(true);
    expect(extractContactEmail("Reach out at founder@agentlab.io for details")).toBe("founder@agentlab.io");
    expect(decodeHtmlText("Build &amp; deploy<p>MCP server&#x2F;tool")).toBe("Build & deploy\nMCP server/tool");

    // Upwork URL & non-evasive risk guard
    expect(buildUpworkSearchUrl({ query: "AI Agent", contract_type: "hourly", min_hourly_usd: 50 })).toContain(
      "hourly_rate=50-",
    );
    expect(detectUpworkRiskOrAuthState({ url: "https://www.upwork.com/nx/search/jobs/", title: "Just a moment...", text: "Verify you are human" })).toMatchObject({
      blocked: true,
      code: "CLOUDFLARE_CHALLENGE",
    });
    expect(detectUpworkRiskOrAuthState({ url: "https://www.upwork.com/ab/account-security/login", title: "Log In" })).toMatchObject({
      blocked: true,
      code: "AUTH_REQUIRED",
    });

    // Side-hustle hardFilter behavior: allows "外包", enforces $50/hr / $1000 / ¥5000, keeps undisclosed budget
    const { store } = createTestStore();
    const highBudgetCn = store.ingestLead({
      provider: "freelance_feeds",
      rule_id: "v2ex_side_hustle_ai",
      track: "side_hustle_cn",
      priority: "high",
      source_job_id: "v2ex:999001",
      company: "V2EX/client1",
      title: "AI Agent 工作流外包开发",
      salary: "¥12000",
      description: "需要一位资深工程师定制飞书 AI Agent 工具，预算 1.2万。",
    }).opportunity!;
    expect(
      evaluateHardFilter(highBudgetCn, store, { min_fixed_rmb: 5000, allow_undisclosed_budget: true }).passed,
    ).toBe(true);

    const lowBudgetGlobal = store.ingestLead({
      provider: "upwork_ego_lite",
      rule_id: "upwork_ai_agent_automation",
      track: "side_hustle_global",
      priority: "high",
      source_job_id: "upwork:low1",
      company: "Upwork Client",
      title: "Build small scraper",
      salary: "$25/hr",
      description: "Simple script, $25/hr max.",
    }).opportunity!;
    expect(
      evaluateHardFilter(lowBudgetGlobal, store, { min_hourly_usd: 50, min_fixed_usd: 1000, allow_undisclosed_budget: true }),
    ).toMatchObject({ passed: false, reason: "hard_filter:hourly_below_50usd" });

    const undisclosedClear = store.ingestLead({
      provider: "freelance_feeds",
      rule_id: "hn_freelance_ai",
      track: "side_hustle_global",
      priority: "high",
      source_job_id: "hn:clear1",
      company: "Acme AI",
      title: "SEEKING FREELANCER — MCP Agent Runtime",
      description: "Looking for senior TS/Python engineer for 4-week contract to build MCP automation tooling.",
    }).opportunity!;
    expect(
      evaluateHardFilter(undisclosedClear, store, { min_hourly_usd: 50, min_fixed_usd: 1000, allow_undisclosed_budget: true }).passed,
    ).toBe(true);
  });
});
