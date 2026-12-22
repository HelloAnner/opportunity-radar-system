import {
  AlertTriangle,
  ArrowRight,
  Ban,
  Bot,
  Briefcase,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileCheck2,
  FlaskConical,
  Hand,
  Inbox,
  Layers,
  Loader2,
  Mail,
  MessageCircle,
  MessageSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Paperclip,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Sparkles,
  Star,
  Sun,
  Target,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { ConfigActivityPanel } from "./components/ConfigActivityPanel";
import { MarkdownView } from "./components/MarkdownView";
import { ProvidersPanel } from "./components/ProvidersPanel";
import { QuickAddModal } from "./components/QuickAddModal";
import type { ConversationMessage, OpportunityItem, StateSnapshot } from "./types";

type DeckKey = "inbox" | "active" | "rejected";
type PoolViewKey = "all" | "target" | "warmup" | "normal" | "active";
type SourceFilterKey = "all" | "boss_search" | "boss_chat" | "hiring_radar" | "csv_import" | "url_watch" | "manual";

function resolvePoolBucket(item: OpportunityItem): Exclude<PoolViewKey, "all"> {
  if (item.stage === "03_pool" || item.stage === "04_dossiers") return "active";
  if (item.pool_tier === "target" || item.status === "watching") return "target";
  if (item.pool_tier === "warmup") return "warmup";
  return "normal";
}

const POOL_LABELS: Record<PoolViewKey, string> = {
  all: "全部候选",
  target: "重点暂存",
  warmup: "练手候选",
  normal: "普通待选",
  active: "正式跟进",
};

function getCardSourceKind(item: OpportunityItem): Exclude<SourceFilterKey, "all"> {
  if (
    item.boss_meta?.source_kind === "chat_inbox" ||
    item.rule_id.includes("chat") ||
    item.tags?.includes("source:boss_chat_inbox")
  ) {
    return "boss_chat";
  }
  if (
    item.provider === "boss_ego_lite" ||
    item.provider === "boss_agent_cli" ||
    item.providers.includes("boss_ego_lite") ||
    item.providers.includes("boss_agent_cli")
  ) {
    return "boss_search";
  }
  if (item.provider === "csv_import") return "csv_import";
  if (item.provider === "url_watch") return "url_watch";
  if (item.provider === "manual") return "manual";
  return "hiring_radar";
}

const SOURCE_LABELS: Record<SourceFilterKey, string> = {
  all: "全部来源",
  boss_search: "Boss · 岗位",
  boss_chat: "Boss · 消息",
  hiring_radar: "官网 / ATS",
  csv_import: "CSV 导入",
  url_watch: "URL / RSS",
  manual: "手动录入",
};

const DECK_LABELS: Record<DeckKey, string> = {
  inbox: "待处理",
  active: "跟进中",
  rejected: "已忽略",
};

function ScoreGauge({ score }: { score: number }) {
  const clamped = Math.max(0, Math.min(100, score));
  const r = 46;
  const cx = 66;
  const cy = 62;
  const startAngle = Math.PI * 0.88;
  const endAngle = Math.PI * 2.12;
  const totalSpan = endAngle - startAngle;
  const activeEnd = startAngle + (totalSpan * clamped) / 100;

  const pt = (ang: number) => ({
    x: cx + r * Math.cos(ang),
    y: cy + r * Math.sin(ang),
  });
  const bgStart = pt(startAngle);
  const bgEnd = pt(endAngle);
  const actEnd = pt(activeEnd);
  const largeArc = activeEnd - startAngle > Math.PI ? 1 : 0;

  return (
    <div className="gauge-box">
      <svg width="132" height="90" viewBox="0 0 132 90">
        <defs>
          <linearGradient id="scoreArcGrad" x1="0%" y1="100%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#34D399" />
            <stop offset="100%" stopColor="#1CB863" />
          </linearGradient>
        </defs>
        <path
          d={`M ${bgStart.x} ${bgStart.y} A ${r} ${r} 0 1 1 ${bgEnd.x} ${bgEnd.y}`}
          fill="none"
          stroke="var(--gauge-track)"
          strokeWidth="10"
          strokeLinecap="round"
        />
        {clamped > 0 ? (
          <path
            d={`M ${bgStart.x} ${bgStart.y} A ${r} ${r} 0 ${largeArc} 1 ${actEnd.x} ${actEnd.y}`}
            fill="none"
            stroke="url(#scoreArcGrad)"
            strokeWidth="10"
            strokeLinecap="round"
          />
        ) : null}
        <circle cx={actEnd.x} cy={actEnd.y} r="5.5" fill="var(--gauge-knob-fill)" stroke="#1CB863" strokeWidth="3" />
      </svg>
      <div className="gauge-value">{clamped}</div>
      <div className="gauge-sub">匹配度 / 100</div>
    </div>
  );
}

function getStatusBadge(item: OpportunityItem): { text: string; tone: string } {
  if (item.stage === "99_archive") return { text: "已忽略", tone: "" };
  if (item.research_status === "running") return { text: "自动背调中", tone: "purple" };
  if (item.boss_meta?.applied) return { text: "Boss 已发简历", tone: "emerald" };
  if (item.boss_meta?.wechat_requested) return { text: "已请求换微信", tone: "emerald" };
  if (item.email_sent_at) return { text: "已发/归档邮件", tone: "emerald" };
  if (item.stage === "04_dossiers") return { text: "已出背调", tone: "emerald" };
  if (item.stage === "03_pool") return { text: "跟进中", tone: "blue" };
  if (item.status === "watching") return { text: "观望中", tone: "amber" };
  return { text: "待处理", tone: "emerald" };
}

function isLikelyTruncatedJd(text: string): boolean {
  const s = (text ?? "").trim();
  if (!s) return true;
  if (s.length < 220) return true;
  if (/(\.{3}|…)\s*$/.test(s)) return true;
  if (/\n\s*1\.\s*(\.{3}|…)/.test(s)) return true;
  return false;
}

function renderCompanyIntelGrid(item: OpportunityItem) {
  const ci = item.company_intel;
  if (!ci || (!ci.nature && !ci.status && !ci.reputation && !ci.future_trend)) {
    return null;
  }
  const cards = [
    { key: "nature", label: "公司性质", tag: ci.nature_tag, body: ci.nature, tone: "blue" },
    { key: "status", label: "当前状态", tag: ci.status_tag, body: ci.status, tone: "emerald" },
    { key: "reputation", label: "行业风评", tag: ci.reputation_tag, body: ci.reputation, tone: "purple" },
    { key: "trend", label: "未来趋势", tag: ci.trend_tag, body: ci.future_trend, tone: "amber" },
  ];
  return (
    <div className="intel-grid-4">
      {cards.map((c) => (
        <div key={c.key} className="intel-mini-card">
          <div className="intel-mini-head">
            <span className="intel-mini-label">{c.label}</span>
            {c.tag ? <span className={`badge ${c.tone}`}>{c.tag}</span> : null}
          </div>
          <div className="intel-mini-body">{c.body || "未核实 — 需人工进一步确认。"}</div>
        </div>
      ))}
    </div>
  );
}

function parseSources(sources: string): Array<{ label: string; url: string }> {
  const res: Array<{ label: string; url: string }> = [];
  for (const line of sources.split(/\r?\n/)) {
    const m = line.match(/(https?:\/\/\S+)/);
    if (!m) continue;
    const url = m[1]!;
    const label = line.replace(/^-\s*/, "").replace(url, "").replace(/—\s*$/, "").trim() || url;
    res.push({ label, url });
  }
  return res;
}

export function App() {
  const [snapshot, setSnapshot] = useState<StateSnapshot | null>(null);
  const [navMode, setNavMode] = useState<"deck" | "pool">("deck");
  const [deck, setDeck] = useState<DeckKey>("inbox");
  const [poolView, setPoolView] = useState<PoolViewKey>("all");
  const [sourceFilter, setSourceFilter] = useState<SourceFilterKey>("all");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    typeof document !== "undefined" && document.documentElement.dataset.theme === "dark"
      ? "dark"
      : "light",
  );
  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = next;
      try {
        localStorage.setItem("radar-theme", next);
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  }, []);
  const [mainView, setMainView] = useState<"cards" | "providers" | "config">("cards");
  const [cardTab, setCardTab] = useState<"overview" | "jd" | "intel" | "chat">("overview");
  const [cursorIndex, setCursorIndex] = useState(0);

  // Bottom horizontal dialog box state
  const [draft, setDraft] = useState("");
  const [emailMode, setEmailMode] = useState(false);
  const [emailTo, setEmailTo] = useState("");
  const [emailSubject, setEmailSubject] = useState("");
  const [senderRole, setSenderRole] = useState<"me" | "recruiter">("me");
  const [askAiOnSend, setAskAiOnSend] = useState(false);

  // Secondary modal & action state
  const [showAdd, setShowAdd] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [syncingProviders, setSyncingProviders] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const tabScrollRef = useRef<HTMLDivElement | null>(null);

  const showToast = useCallback((msg: string) => setToast(msg), []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  const refresh = useCallback(async () => {
    try {
      const data = await api.getState();
      setSnapshot(data);
    } catch (err) {
      showToast(`连接异常: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [showToast]);

  useEffect(() => {
    void refresh();
    const es = new EventSource("/api/events");
    es.addEventListener("record_changed", () => void refresh());
    es.addEventListener("activity", () => void refresh());
    return () => es.close();
  }, [refresh]);

  const stageBuckets = useMemo(() => {
    const all = snapshot?.opportunities ?? [];
    const inbox = all
      .filter(
        (o) =>
          (o.stage === "02_kanban" || o.stage === "01_queue") &&
          o.pool_tier !== "target" &&
          o.status !== "watching",
      )
      .sort((a, b) => (b.fit_score ?? 0) - (a.fit_score ?? 0));
    const active = all
      .filter((o) => o.stage === "03_pool" || o.stage === "04_dossiers")
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    const rejected = all
      .filter((o) => o.stage === "99_archive")
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return { inbox, active, rejected };
  }, [snapshot]);

  const poolBuckets = useMemo(() => {
    const activeAll = (snapshot?.opportunities ?? [])
      .filter((o) => o.stage === "02_kanban" || o.stage === "03_pool" || o.stage === "04_dossiers")
      .sort((a, b) => (b.fit_score ?? 0) - (a.fit_score ?? 0));
    const buckets: Record<PoolViewKey, OpportunityItem[]> = {
      all: activeAll,
      target: [],
      warmup: [],
      normal: [],
      active: [],
    };
    for (const o of activeAll) {
      buckets[resolvePoolBucket(o)].push(o);
    }
    return buckets;
  }, [snapshot]);

  const activeStageList = navMode === "pool" ? poolBuckets[poolView] : stageBuckets[deck];

  const sourceCounts = useMemo(() => {
    const counts: Record<SourceFilterKey, number> = {
      all: activeStageList.length,
      boss_search: 0,
      boss_chat: 0,
      hiring_radar: 0,
      csv_import: 0,
      url_watch: 0,
      manual: 0,
    };
    for (const o of activeStageList) {
      counts[getCardSourceKind(o)] += 1;
    }
    return counts;
  }, [activeStageList]);

  const currentList = useMemo(() => {
    return activeStageList.filter((o) => {
      if (sourceFilter !== "all" && getCardSourceKind(o) !== sourceFilter) return false;
      return true;
    });
  }, [activeStageList, sourceFilter]);
  const safeIndex = currentList.length === 0 ? 0 : Math.min(cursorIndex, currentList.length - 1);
  const current = currentList[safeIndex] ?? null;

  const isBossCard = Boolean(
    current &&
      (current.provider === "boss_ego_lite" ||
        current.provider === "boss_agent_cli" ||
        current.providers.includes("boss_ego_lite") ||
        current.providers.includes("boss_agent_cli")),
  );

  // Sync contextual defaults when switching cards
  useEffect(() => {
    setDraft("");
    setSenderRole("me");
    setAskAiOnSend(false);
    if (!current) {
      setEmailMode(false);
      setEmailTo("");
      setEmailSubject("");
      return;
    }
    const isBoss =
      current.provider === "boss_ego_lite" ||
      current.provider === "boss_agent_cli" ||
      current.providers.includes("boss_ego_lite") ||
      current.providers.includes("boss_agent_cli");
    setEmailMode(!isBoss);
    setEmailTo(current.contact_email ?? "");
    setEmailSubject(`应聘 ${current.title} — ${current.company}`);
  }, [current?.id]);

  useEffect(() => {
    if (tabScrollRef.current) {
      tabScrollRef.current.scrollTop = 0;
    }
    if (cardTab === "chat") {
      chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [current?.id, cardTab, current?.sections.conversation?.length]);

  const goPrev = useCallback(() => {
    if (currentList.length <= 1) return;
    setCursorIndex((i) => (i - 1 + currentList.length) % currentList.length);
  }, [currentList.length]);

  const goNext = useCallback(() => {
    if (currentList.length <= 1) return;
    setCursorIndex((i) => (i + 1) % currentList.length);
  }, [currentList.length]);

  const handleSetTier = async (tier: "target" | "warmup" | "normal" | "avoid") => {
    if (!current || busyAction) return;
    setBusyAction(`tier_${tier}`);
    try {
      await api.doAction(current.id, "set_tier", { tier, apply_to_company: true });
      const label =
        tier === "target"
          ? "重点暂存（已保护，不触发 3 次自动屏蔽）"
          : tier === "warmup"
            ? "练手候选（已同步公司分层）"
            : tier === "avoid"
              ? "避雷"
              : "普通待选";
      showToast(`已设为「${label}」并同步 data/pool/`);
      await refresh();
    } catch (err) {
      showToast(`分类更新失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  // Left: "Not Interested" -> archive + learn auto-filter rule (protects target companies from 3-strike block)
  const handleReject = async (blockCompany = false) => {
    if (!current || busyAction) return;
    setBusyAction("reject");
    const isProtected = current.pool_tier === "target" && !blockCompany;
    try {
      await api.doAction(current.id, "reject", { block_company: blockCompany });
      showToast(
        blockCompany
          ? `已屏蔽公司「${current.company}」，后续自动过滤`
          : isProtected
            ? "已仅过滤此岗位（重点公司已保护，不自动屏蔽整家）"
            : "已标为不考虑，同类岗位后续自动过滤",
      );
      await refresh();
    } catch (err) {
      showToast(`操作失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  // Boss Interactive Quick Actions
  const handleBossQuickAction = async (
    action: "greet" | "send_resume" | "exchange_wechat" | "sync_chat",
  ) => {
    if (!current || busyAction) return;
    setBusyAction(action);
    try {
      const msg = draft.trim() || undefined;
      const res = await api.bossAction(current.id, action, msg);
      if (action === "greet" && msg) setDraft("");
      showToast(res.message);
      await refresh();
    } catch (err) {
      showToast(`Boss 操作失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  // AI Draft Reply / Email into the bottom input box
  const handleAiDraft = async () => {
    if (!current || busyAction) return;
    setBusyAction("ai_draft");
    try {
      if (!isBossCard) {
        const res = await api.draftEmail(current.id, draft.trim() || undefined);
        if (res.to && !emailTo) setEmailTo(res.to);
        setEmailSubject(res.subject);
        setEmailMode(true);
        setDraft(res.body);
        showToast("已生成求职邮件正文，核对后点击「发送邮件」即可");
      } else {
        const res = await api.draftReply(current.id, draft.trim() || undefined);
        setDraft(res.draft);
        showToast("已生成沟通话术到输入框，可直接编辑发送");
      }
      inputRef.current?.focus();
    } catch (err) {
      showToast(`起草失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  // Send Email (for official JD cards)
  const handleSendEmail = async () => {
    if (!current || busyAction) return;
    const body = draft.trim();
    if (!body) {
      await handleAiDraft();
      return;
    }
    setBusyAction("send_email");
    try {
      const res = await api.sendEmail(current.id, {
        to: emailTo,
        subject: emailSubject || `应聘 ${current.title} — ${current.company}`,
        body,
      });
      setDraft("");
      showToast(res.message);
      await refresh();
    } catch (err) {
      showToast(`邮件发送失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  // Bottom Right Primary Send / Handle button
  const handlePrimarySubmit = async () => {
    if (!current || busyAction) return;

    if (current.stage === "99_archive") {
      setBusyAction("restore");
      try {
        await api.doAction(current.id, "restore", { target_stage: "02_kanban" });
        showToast("已恢复到「待处理」");
        await refresh();
      } finally {
        setBusyAction(null);
      }
      return;
    }

    const trimmed = draft.trim();
    if (emailMode && !isBossCard && trimmed) {
      await handleSendEmail();
      return;
    }

    setBusyAction("send");
    try {
      if (trimmed) {
        await api.sendMessage(current.id, {
          content: trimmed,
          role: senderRole,
          channel: isBossCard ? "boss" : "web",
          ask_ai: askAiOnSend,
          auto_promote: true,
        });
        setDraft("");
        setSenderRole("me");
        showToast(
          askAiOnSend
            ? "已发送并生成 AI 回复建议"
            : current.stage === "02_kanban"
              ? "已记录消息并转入「跟进中」（后台自动查背调）"
              : "已添加到对话记录",
        );
        await refresh();
      } else {
        await api.doAction(current.id, "pool");
        showToast("已转入「跟进中」并自动启动联网背调");
        await refresh();
      }
    } catch (err) {
      showToast(`提交失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleUploadResume = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      const result = String(reader.result ?? "");
      const b64 = result.includes(",") ? result.split(",")[1]! : result;
      try {
        const res = await api.uploadResume(file.name, b64);
        showToast(`已上传简历附件「${res.filename}」至 profile/`);
        await refresh();
      } catch (err) {
        showToast(`上传失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    reader.readAsDataURL(file);
    e.target.value = "";
  };

  const handleScanBossChat = async () => {
    setSyncingProviders(true);
    showToast("正在扫描 Boss 消息列表与历史对话，请稍候…");
    try {
      const res = await api.runProviders({
        provider: "boss_ego_lite",
        rule_id: "boss_chat_unread",
        evaluate_queue: true,
      });
      const r = (res.ruleResults[0] as
        | { fetched?: number; ingested?: number; deduped?: number; error?: string }
        | undefined);
      if (r?.error) {
        showToast(`Boss 消息扫描异常: ${r.error}`);
      } else if ((r?.fetched ?? 0) === 0) {
        showToast("近期无新增未读或待回复的 Boss 消息");
      } else {
        showToast(
          `Boss 消息扫描完成：命中 ${r?.fetched ?? 0} 条，新增 ${r?.ingested ?? 0} 张，更新 ${r?.deduped ?? 0} 张`,
        );
      }
      await refresh();
    } catch (err) {
      showToast(`Boss 消息扫描失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSyncingProviders(false);
    }
  };

  const handleRunProviders = async () => {
    setSyncingProviders(true);
    try {
      const res = await api.runProviders({ evaluate_queue: true });
      const total = (res.ruleResults as Array<{ ingested?: number }>).reduce(
        (sum, r) => sum + (r.ingested ?? 0),
        0,
      );
      showToast(`同步完成：新增 ${total} 条机会并完成评估`);
      await refresh();
    } catch (err) {
      showToast(`同步失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSyncingProviders(false);
    }
  };

  if (!snapshot) {
    return (
      <div className="bento-shell" style={{ alignItems: "center", justifyContent: "center" }}>
        正在加载机会雷达…
      </div>
    );
  }

  const primaryResume = snapshot.runtime.resume_attachments?.[0];
  const st = current ? getStatusBadge(current) : null;
  const hasDossier =
    current &&
    current.sections.dossier &&
    !current.sections.dossier.includes("Pending follow-up pool research");
  const sources = current ? parseSources(current.sections.sources || "") : [];
  const messages: ConversationMessage[] = current?.sections.conversation ?? [];

  return (
    <div className="bento-shell">
      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,.doc,.docx,.md"
        style={{ display: "none" }}
        onChange={handleUploadResume}
      />

      <div className={`workspace-grid ${sidebarOpen ? "" : "sidebar-collapsed"}`}>
        {/* Left Vertical Navigation List (Scales cleanly to many sources & rules) */}
        {sidebarOpen ? (
          <aside className="radar-sidebar">
            <div className="sidebar-brand">
              <div className="brand-dot" />
              <div style={{ minWidth: 0 }}>
                <div className="brand-title">机会雷达</div>
                <div className="brand-sub">{snapshot.runtime.llm_model || snapshot.runtime.llm_mode}</div>
              </div>
            </div>

            <div className="sidebar-scroll">
              <div className="sidebar-section">
                <div className="sidebar-label">信息来源</div>
                {([
                  "all",
                  "boss_search",
                  "boss_chat",
                  "hiring_radar",
                  ...(sourceCounts.csv_import > 0 ? (["csv_import"] as const) : []),
                  ...(sourceCounts.url_watch > 0 ? (["url_watch"] as const) : []),
                  ...(sourceCounts.manual > 0 ? (["manual"] as const) : []),
                ] as SourceFilterKey[]).map((key) => (
                  <button
                    key={key}
                    className={`nav-row ${mainView === "cards" && sourceFilter === key ? "active" : ""}`}
                    onClick={() => {
                      setMainView("cards");
                      setSourceFilter(key);
                      setCursorIndex(0);
                    }}
                  >
                    <span className="nav-row-left">
                      <span className={`source-dot ${key}`} />
                      <span>{SOURCE_LABELS[key]}</span>
                    </span>
                    <span className="nav-row-count">{sourceCounts[key]}</span>
                  </button>
                ))}
              </div>

              <div className="sidebar-section">
                <div className="sidebar-label">状态</div>
                {([
                  ["inbox", Inbox, stageBuckets.inbox.length],
                  ["active", Layers, stageBuckets.active.length],
                  ["rejected", Trash2, stageBuckets.rejected.length],
                ] as const).map(([key, Icon, count]) => (
                  <button
                    key={key}
                    className={`nav-row ${mainView === "cards" && navMode === "deck" && deck === key ? "active" : ""}`}
                    onClick={() => {
                      setMainView("cards");
                      setNavMode("deck");
                      setDeck(key);
                      setCursorIndex(0);
                    }}
                  >
                    <span className="nav-row-left">
                      <Icon size={14} />
                      <span>{DECK_LABELS[key]}</span>
                    </span>
                    <span className="nav-row-count">{count}</span>
                  </button>
                ))}
              </div>

              <div className="sidebar-section">
                <div className="sidebar-label">候选池</div>
                {([
                  ["all", Layers, poolBuckets.all.length],
                  ["target", Star, poolBuckets.target.length],
                  ["warmup", Target, poolBuckets.warmup.length],
                  ["normal", Inbox, poolBuckets.normal.length],
                  ["active", CheckCircle2, poolBuckets.active.length],
                ] as const).map(([key, Icon, count]) => (
                  <button
                    key={key}
                    className={`nav-row ${mainView === "cards" && navMode === "pool" && poolView === key ? "active" : ""}`}
                    onClick={() => {
                      setMainView("cards");
                      setNavMode("pool");
                      setPoolView(key);
                      setCursorIndex(0);
                    }}
                  >
                    <span className="nav-row-left">
                      <Icon size={14} />
                      <span>{POOL_LABELS[key]}</span>
                    </span>
                    <span className="nav-row-count">{count}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="sidebar-footer">
              <button
                className={`nav-row ${mainView === "providers" ? "active" : ""}`}
                onClick={() => setMainView("providers")}
              >
                <span className="nav-row-left">
                  <SlidersHorizontal size={14} />
                  <span>源与规则</span>
                </span>
              </button>
              <button
                className={`nav-row ${mainView === "config" ? "active" : ""}`}
                onClick={() => setMainView("config")}
              >
                <span className="nav-row-left">
                  <Bot size={14} />
                  <span>简历与日志</span>
                </span>
              </button>
            </div>
          </aside>
        ) : null}

        {/* Right Main Column: Slim Header + Single-Purpose Focused Page */}
        <main className="radar-main">
          <header className="stage-bar">
            <div className="stage-bar-left">
              <button
                className="icon-pill-btn"
                onClick={() => setSidebarOpen((v) => !v)}
                aria-label={sidebarOpen ? "收起侧栏" : "展开侧栏"}
                title={sidebarOpen ? "收起侧栏" : "展开侧栏"}
              >
                {sidebarOpen ? <PanelLeftClose size={15} /> : <PanelLeftOpen size={15} />}
              </button>
              {mainView === "cards" ? (
                <>
                  <div className="stage-crumb">
                    <span>{navMode === "pool" ? `候选池 · ${POOL_LABELS[poolView]}` : DECK_LABELS[deck]}</span>
                    <span className="crumb-sep">/</span>
                    <span className="crumb-strong">{SOURCE_LABELS[sourceFilter]}</span>
                  </div>
                  <div className="stepper-pill">
                    <button
                      className="stepper-btn"
                      onClick={goPrev}
                      disabled={currentList.length <= 1}
                      aria-label="上一张"
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <span style={{ padding: "0 4px" }}>
                      {currentList.length > 0 ? `${safeIndex + 1} / ${currentList.length}` : "0 / 0"}
                    </span>
                    <button
                      className="stepper-btn"
                      onClick={goNext}
                      disabled={currentList.length <= 1}
                      aria-label="下一张"
                    >
                      <ChevronRight size={14} />
                    </button>
                  </div>
                </>
              ) : (
                <div className="stage-crumb">
                  <span className="crumb-strong">
                    {mainView === "providers" ? "源与规则管理" : "简历、配置与活动日志"}
                  </span>
                </div>
              )}
            </div>

            <div className="topbar-right">
              <button
                className="soft-pill-btn"
                onClick={toggleTheme}
                aria-label={theme === "dark" ? "切换亮色模式" : "切换暗色模式"}
                title={theme === "dark" ? "切换亮色模式" : "切换暗色模式"}
              >
                {theme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
                {theme === "dark" ? "亮色" : "暗色"}
              </button>
              <button className="soft-pill-btn" onClick={handleScanBossChat} disabled={syncingProviders}>
                <MessageCircle size={12} /> 扫 Boss 消息
              </button>
              <button className="soft-pill-btn" onClick={() => setShowAdd(true)}>
                <Plus size={13} /> 录入
              </button>
              <button className="soft-pill-btn primary" onClick={handleRunProviders} disabled={syncingProviders}>
                <RefreshCw size={12} className={syncingProviders ? "spin" : ""} /> 全部同步
              </button>
            </div>
          </header>

          {/* Full-Width Focused View Surface */}
          {mainView === "providers" ? (
            <div className="full-page-card">
              <ProvidersPanel snapshot={snapshot} onRefresh={refresh} onToast={showToast} />
            </div>
          ) : mainView === "config" ? (
            <div className="full-page-card">
              <ConfigActivityPanel snapshot={snapshot} onRefresh={refresh} onToast={showToast} />
            </div>
          ) : (
          <div className="bento-card">
          {!current ? (
            <div className="empty-bento">
              <div className="icon-tile emerald" style={{ width: 42, height: 42, borderRadius: 14 }}>
                <CheckCircle2 size={22} />
              </div>
              <h2 style={{ margin: 0, fontSize: 18 }}>
                {deck === "inbox"
                  ? "待处理卡片已清空"
                  : deck === "active"
                    ? "暂无跟进中机会"
                    : "暂无已忽略记录"}
              </h2>
              <p style={{ margin: 0, color: "var(--muted)", fontSize: 13 }}>
                点击右上角「全部同步」拉取最新机会，或在左侧切换其他状态/来源查看。
              </p>
              <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
                <button className="btn btn-primary" onClick={handleRunProviders} disabled={syncingProviders}>
                  <RefreshCw size={13} className={syncingProviders ? "spin" : ""} /> 立即同步
                </button>
                <button className="btn" onClick={() => setShowAdd(true)}>
                  <Plus size={13} /> 手动录入 / CSV
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* Dedicated Card Functional Tabs Bar */}
              <div className="card-tabs-bar">
                <div className="card-tabs-strip">
                  <button
                    className={`card-tab-btn ${cardTab === "overview" ? "active" : ""}`}
                    onClick={() => setCardTab("overview")}
                  >
                    概览
                  </button>
                  <button
                    className={`card-tab-btn ${cardTab === "jd" ? "active" : ""}`}
                    onClick={() => setCardTab("jd")}
                  >
                    <Briefcase size={13} /> 岗位描述
                  </button>
                  <button
                    className={`card-tab-btn ${cardTab === "intel" ? "active" : ""}`}
                    onClick={() => setCardTab("intel")}
                  >
                    <FlaskConical size={13} /> 背调档案
                    {hasDossier ? <span className="tab-dot emerald" /> : null}
                    {current.research_status === "running" ? <Loader2 size={11} className="spin" /> : null}
                  </button>
                  <button
                    className={`card-tab-btn ${cardTab === "chat" ? "active" : ""}`}
                    onClick={() => setCardTab("chat")}
                  >
                    <MessageSquare size={13} /> {isBossCard ? "Boss 对话" : "邮件与对话"}
                    {messages.length > 0 ? <span className="tab-count">{messages.length}</span> : null}
                  </button>
                </div>

                <div className="card-tabs-meta">
                  {st ? (
                    <span className={`status-pill ${st.tone}`}>
                      <span className="s-dot" />
                      {st.text}
                    </span>
                  ) : null}
                  <span className="badge mono">{current.rule_id}</span>
                  {current.url ? (
                    <a
                      href={current.url}
                      target="_blank"
                      rel="noreferrer"
                      className="badge"
                      style={{ textDecoration: "none", color: "var(--blue)" }}
                    >
                      <ExternalLink size={11} /> 原链接
                    </a>
                  ) : null}
                </div>
              </div>

              {/* Focused Single-Purpose Tab Canvas */}
              <div className="tab-page-body" ref={tabScrollRef}>
                {cardTab === "overview" ? (
                  <div className="overview-stack">
                    <div className="top-pair">
                      <div className="white-panel">
                        <div className="identity-top">
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <span
                              className={`badge ${
                                getCardSourceKind(current) === "boss_chat"
                                  ? "amber"
                                  : isBossCard
                                    ? "purple"
                                    : "blue"
                              }`}
                              style={{ fontFamily: "var(--font-mono)" }}
                            >
                              {getCardSourceKind(current) === "boss_chat"
                                ? "Boss · 消息列表"
                                : isBossCard
                                  ? "Boss · 岗位扫描"
                                  : `官网 / ATS · ${current.provider}`}
                            </span>
                            {current.boss_meta?.unread_count ? (
                              <span className="badge crimson">未读 {current.boss_meta.unread_count}</span>
                            ) : current.boss_meta?.awaiting_reply ? (
                              <span className="badge amber">待回复</span>
                            ) : null}
                            <span style={{ fontWeight: 700, fontSize: 13.5, color: "var(--ink-soft)" }}>
                              {current.company}
                            </span>
                            {current.company_intel?.resolved_company &&
                            current.company_intel.resolved_company !== current.company &&
                            !current.company_intel.resolved_company.includes("未公开") ? (
                              <span className="resolved-company-pill">
                                真实主体：{current.company_intel.resolved_company}
                              </span>
                            ) : null}
                          </div>
                        </div>

                        <h1 className="identity-title">{current.title}</h1>

                        <div className="meta-pill-row">
                          {current.pool_tier === "target" || current.status === "watching" ? (
                            <span className="badge purple">★ 重点暂存</span>
                          ) : current.pool_tier === "warmup" ? (
                            <span className="badge blue">练手候选</span>
                          ) : current.pool_tier === "avoid" ? (
                            <span className="badge crimson">避雷</span>
                          ) : null}
                          {current.company_intel?.nature_tag ? (
                            <span className="badge blue">性质：{current.company_intel.nature_tag}</span>
                          ) : null}
                          {current.company_intel?.status_tag ? (
                            <span className="badge emerald">状态：{current.company_intel.status_tag}</span>
                          ) : null}
                          {current.company_intel?.reputation_tag ? (
                            <span className="badge purple">风评：{current.company_intel.reputation_tag}</span>
                          ) : null}
                          {current.company_intel?.trend_tag ? (
                            <span className="badge amber">趋势：{current.company_intel.trend_tag}</span>
                          ) : null}
                          {current.city && current.city !== "unspecified" ? (
                            <span className="stat-pill">
                              <span className="stat-pill-k">城市</span>
                              <span className="stat-pill-v">{current.city}</span>
                            </span>
                          ) : null}
                          {current.salary ? (
                            <span className="stat-pill">
                              <span className="stat-pill-k">薪资</span>
                              <span className="stat-pill-v">{current.salary}</span>
                            </span>
                          ) : null}
                          {current.boss_meta?.initiated_by ? (
                            <span className="stat-pill">
                              <span className="stat-pill-k">沟通来源</span>
                              <span className="stat-pill-v">{current.boss_meta.initiated_by}</span>
                            </span>
                          ) : null}
                          {current.boss_meta?.boss_name ? (
                            <span className="stat-pill">
                              <span className="stat-pill-k">联系人</span>
                              <span className="stat-pill-v">
                                {current.boss_meta.boss_name}
                                {current.boss_meta.boss_title ? ` · ${current.boss_meta.boss_title}` : ""}
                              </span>
                            </span>
                          ) : null}
                          {current.contact_email ? (
                            <span className="stat-pill">
                              <span className="stat-pill-k">投递邮箱</span>
                              <span className="stat-pill-v">{current.contact_email}</span>
                            </span>
                          ) : null}
                          <span className="stat-pill">
                            <span className="stat-pill-k">发现</span>
                            <span className="stat-pill-v">
                              {current.sighting_age_days === 0 ? "今天" : `${current.sighting_age_days}天前`}
                            </span>
                          </span>
                        </div>
                      </div>

                      <div className="white-panel gauge-card">
                        <ScoreGauge score={current.fit_score ?? 0} />
                        <div className="mini-pills-col">
                          <div className="mini-pill-row">
                            <span>匹配亮点</span>
                            <span>{current.pros.length} 项</span>
                          </div>
                          <div className="mini-pill-row">
                            <span>渠道交叉</span>
                            <span>{current.providers.length} 个</span>
                          </div>
                          <div className="mini-pill-row">
                            <span>对话轮次</span>
                            <span>{messages.length} 轮</span>
                          </div>
                          <div className="mini-pill-row">
                            <span>背调状态</span>
                            <span>{hasDossier ? "已生成" : current.research_status === "running" ? "检索中" : "待检索"}</span>
                          </div>
                        </div>
                      </div>
                    </div>

                    {current.triage_summary ? (
                      <div className="white-panel summary-strip">
                        <div className="summary-label">初筛结论</div>
                        <div className="summary-text">{current.triage_summary}</div>
                      </div>
                    ) : null}

                    {/* Auto Background Company Intelligence (DashScope Web Search) */}
                    <div className="white-panel" style={{ gap: 10 }}>
                      <div className="panel-head" style={{ paddingBottom: 8 }}>
                        <div className="panel-title-wrap">
                          <div className="icon-tile purple">
                            <FlaskConical size={14} />
                          </div>
                          <div>
                            <div className="panel-heading" style={{ fontSize: 13 }}>
                              自动公司背调画像
                            </div>
                            <div style={{ fontSize: 11.5, color: "var(--muted)" }}>
                              {current.company_intel?.resolved_company || current.company}
                              {current.company_intel?.cache_hit ||
                              current.research_budget_used?.search_backend === "company_cache"
                                ? " · 公司缓存命中（0次外部搜索）"
                                : current.company_intel?.search_mode === "dashscope_web_search"
                                  ? " · qwen4-max Web Search 自动评估"
                                  : ""}
                            </div>
                          </div>
                        </div>
                        <button
                          className="btn btn-xs"
                          disabled={Boolean(busyAction) || current.research_status === "running"}
                          onClick={async () => {
                            setBusyAction("research_auto");
                            const forceRefresh = Boolean(current.company_intel?.nature);
                            try {
                              await api.triggerResearch(
                                current.id,
                                false,
                                current.stage === "02_kanban",
                                forceRefresh,
                              );
                              showToast(
                                forceRefresh
                                  ? "已强制刷新该公司 Web Search 背调并增量更新缓存"
                                  : "已在后台启动自动背调（优先命中本地公司缓存）",
                              );
                              await refresh();
                            } finally {
                              setBusyAction(null);
                            }
                          }}
                        >
                          {current.research_status === "running" ? (
                            <Loader2 size={11} className="spin" />
                          ) : (
                            <RefreshCw size={11} />
                          )}
                          {current.company_intel?.nature ? "重跑背调" : "立即背调"}
                        </button>
                      </div>
                      {renderCompanyIntelGrid(current) ?? (
                        <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
                          {current.research_status === "running"
                            ? "后台正在调用大模型 Web Search 搜索该公司性质、状态、风评与未来趋势，完成后将自动更新…"
                            : "尚未完成自动背调，点击右侧「立即背调」即可异步检索并标注。"}
                        </div>
                      )}
                    </div>

                    <div className="overview-grid">
                      <div className="white-panel">
                        <div className="panel-head">
                          <div className="panel-title-wrap">
                            <div className="icon-tile emerald">
                              <CheckCircle2 size={15} />
                            </div>
                            <div className="panel-heading">匹配亮点</div>
                          </div>
                        </div>
                        <ul className="bullet-list">
                          {current.pros.length > 0 ? (
                            current.pros.map((p, i) => <li key={i}>{p}</li>)
                          ) : (
                            <li style={{ color: "var(--muted)" }}>基础匹配，可切换至「岗位描述」查看详情。</li>
                          )}
                        </ul>
                      </div>

                      <div className="white-panel">
                        <div className="panel-head">
                          <div className="panel-title-wrap">
                            <div className="icon-tile amber">
                              <AlertTriangle size={15} />
                            </div>
                            <div className="panel-heading">风险与待核实</div>
                          </div>
                        </div>
                        <ul className="bullet-list">
                          {current.red_flags.length > 0 ? (
                            current.red_flags.map((r, i) => <li key={i}>{r}</li>)
                          ) : (
                            <li style={{ color: "var(--muted)" }}>暂未标记明显风险。</li>
                          )}
                        </ul>
                      </div>

                      <div className="white-panel">
                        <div className="panel-head">
                          <div className="panel-title-wrap">
                            <div className="icon-tile blue">
                              <Sparkles size={15} />
                            </div>
                            <div className="panel-heading">建议追问问题</div>
                          </div>
                        </div>
                        <ul className="bullet-list">
                          {current.open_questions.length > 0 ? (
                            current.open_questions.map((q, i) => <li key={i}>{q}</li>)
                          ) : (
                            <li style={{ color: "var(--muted)" }}>暂无追问问题。</li>
                          )}
                        </ul>
                      </div>
                    </div>
                  </div>
                ) : cardTab === "jd" ? (
                  <div className="white-panel full-tab-panel">
                    <div className="panel-head">
                      <div className="panel-title-wrap">
                        <div className="icon-tile blue">
                          <Briefcase size={15} />
                        </div>
                        <div>
                          <div className="panel-heading">{current.title}</div>
                          <div style={{ fontSize: 12, color: "var(--muted)" }}>
                            {current.company}
                            {current.city && current.city !== "unspecified" ? ` · ${current.city}` : ""}
                            {current.salary ? ` · ${current.salary}` : ""}
                          </div>
                        </div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        {isBossCard && isLikelyTruncatedJd(current.sections.description) ? (
                          <span className="badge amber">JD 可能截断</span>
                        ) : isBossCard && current.tags?.includes("boss:full_jd") ? (
                          <span className="badge emerald">完整 JD</span>
                        ) : null}
                        {isBossCard && (current.url || current.boss_meta?.job_id || current.boss_meta?.security_id) ? (
                          <button
                            className="btn btn-xs"
                            disabled={Boolean(busyAction)}
                            onClick={async () => {
                              setBusyAction("refresh_jd");
                              showToast("正在从 Boss 拉取完整 JD…");
                              try {
                                const res = await api.refreshBossJd(current.id);
                                showToast(res.message);
                                await refresh();
                              } catch (err) {
                                showToast(`拉取失败：${err instanceof Error ? err.message : String(err)}`);
                              } finally {
                                setBusyAction(null);
                              }
                            }}
                          >
                            {busyAction === "refresh_jd" ? (
                              <Loader2 size={11} className="spin" />
                            ) : (
                              <RefreshCw size={11} />
                            )}
                            拉取完整 JD
                          </button>
                        ) : null}
                        <span className="badge mono">{current.provider}</span>
                      </div>
                    </div>
                    <pre className="prose-jd prose-spacious">{current.sections.description}</pre>
                  </div>
                ) : cardTab === "intel" ? (
                  <div className="white-panel full-tab-panel">
                    <div className="panel-head">
                      <div className="panel-title-wrap">
                        <div className="icon-tile purple">
                          <FlaskConical size={15} />
                        </div>
                        <div>
                          <div className="panel-heading">公司与岗位背调简报</div>
                          <div style={{ fontSize: 12, color: "var(--muted)" }}>
                            {current.company_intel?.resolved_company || current.company} ·{" "}
                            {current.company_intel?.cache_hit ||
                            current.research_budget_used?.search_backend === "company_cache"
                              ? "公司缓存命中（0次外部搜索）"
                              : current.company_intel?.search_mode === "dashscope_web_search"
                                ? "qwen4-max Web Search 自动背调"
                                : "带引用来源的联网调研"}
                          </div>
                        </div>
                      </div>
                      <button
                        className="btn btn-primary btn-xs"
                        disabled={Boolean(busyAction) || current.research_status === "running"}
                        onClick={async () => {
                          setBusyAction("research");
                          const forceRefresh = Boolean(hasDossier);
                          try {
                            await api.triggerResearch(
                              current.id,
                              false,
                              current.stage === "02_kanban",
                              forceRefresh,
                            );
                            showToast(
                              forceRefresh
                                ? "已强制重搜并增量更新公司缓存"
                                : "已启动自动背调（优先命中公司缓存）",
                            );
                            await refresh();
                          } finally {
                            setBusyAction(null);
                          }
                        }}
                      >
                        {current.research_status === "running" ? (
                          <Loader2 size={12} className="spin" />
                        ) : (
                          <FlaskConical size={12} />
                        )}
                        {hasDossier ? "刷新背调" : "联网查背景"}
                      </button>
                    </div>

                    <div className="flow-strip" style={{ marginTop: 4 }}>
                      <span className="flow-node done">01 队列</span>
                      <ArrowRight size={11} color="#9ca3af" />
                      <span className={`flow-node ${current.stage === "02_kanban" ? "current" : "done"}`}>
                        02 待处理
                      </span>
                      <ArrowRight size={11} color="#9ca3af" />
                      <span className={`flow-node ${current.stage === "03_pool" ? "current" : current.stage === "04_dossiers" ? "done" : ""}`}>
                        03 跟进中
                      </span>
                      <ArrowRight size={11} color="#9ca3af" />
                      <span className={`flow-node ${current.stage === "04_dossiers" ? "done" : ""}`}>
                        04 背调档案
                      </span>
                    </div>

                    {renderCompanyIntelGrid(current)}

                    {hasDossier ? (
                      <MarkdownView content={current.sections.dossier} />
                    ) : (
                      <div className="empty-inline">
                        {current.research_status === "running"
                          ? "正在联网检索公司融资、团队口碑与薪资水平…"
                          : "尚未生成背调档案，点击上方「联网查背景」即可自动检索并生成带出处的调研简报。"}
                      </div>
                    )}

                    {sources.length > 0 ? (
                      <div className="source-row">
                        {sources.map((s, idx) => (
                          <a key={idx} className="source-pill" href={s.url} target="_blank" rel="noreferrer">
                            {s.label}
                          </a>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="white-panel full-tab-panel">
                    <div className="panel-head">
                      <div className="panel-title-wrap">
                        <div className="icon-tile purple">
                          <MessageSquare size={15} />
                        </div>
                        <div>
                          <div className="panel-heading">
                            {isBossCard ? "Boss 直聘对话记录" : "邮件与沟通记录"}
                          </div>
                          <div style={{ fontSize: 12, color: "var(--muted)" }}>
                            {current.company} · {current.title}
                          </div>
                        </div>
                      </div>
                      <span className="badge mono">{messages.length} 轮</span>
                    </div>

                    <div className="chat-stream chat-stream-spacious">
                      {messages.length === 0 ? (
                        <div className="empty-inline">
                          {isBossCard
                            ? "暂无 Boss 历史对话。可在下方直接发送打招呼/消息，或点「同步 Boss 消息」拉取记录。"
                            : "暂无邮件或沟通记录。在下方直接输入邮件正文，点击「发送邮件」即可自动附带简历投递或生成 .eml 草稿。"}
                        </div>
                      ) : (
                        messages.map((m) => (
                          <div
                            key={m.id}
                            className={`chat-bubble-wrap ${m.role === "me" ? "me" : "other"}`}
                          >
                            <div className="chat-meta">
                              {m.role === "me"
                                ? "我"
                                : m.role === "recruiter"
                                  ? "对方 / HR"
                                  : m.role === "assistant"
                                    ? "AI 助手"
                                    : "系统"}{" "}
                              · {m.channel} · {m.ts.slice(11, 16)}
                            </div>
                            <div className={`chat-bubble ${m.role === "me" ? "me" : m.role === "assistant" ? "assistant" : "recruiter"}`}>
                              {m.content}
                            </div>
                          </div>
                        ))
                      )}
                      <div ref={chatEndRef} />
                    </div>
                  </div>
                )}
              </div>

              {/* Bottom Bar: Full Compose Dock on Chat tab, slim Triage Bar on Summary/JD/Intel tabs */}
              {cardTab === "chat" ? (
              <div className="bottom-dialog-wrap">
                <div className="action-pills-bar">
                  <div className="action-pills-group">
                    <button
                      className="action-pill reject"
                      disabled={Boolean(busyAction)}
                      onClick={() => handleReject(false)}
                    >
                      <X size={13} /> 不考虑 · 自动过滤
                    </button>
                    <button
                      className="action-pill"
                      disabled={Boolean(busyAction)}
                      onClick={() => handleReject(true)}
                      title={`屏蔽公司「${current.company}」`}
                    >
                      <Ban size={12} /> 屏蔽公司
                    </button>
                  </div>

                  <div className="action-pills-group">
                    {isBossCard ? (
                      <>
                        <button
                          className="action-pill purple"
                          disabled={Boolean(busyAction)}
                          onClick={() => handleBossQuickAction("greet")}
                        >
                          <Hand size={13} /> {current.boss_meta?.greeted ? "已打招呼" : "打招呼"}
                        </button>
                        <button
                          className="action-pill emerald"
                          disabled={Boolean(busyAction)}
                          onClick={() => handleBossQuickAction("send_resume")}
                        >
                          <FileCheck2 size={13} /> {current.boss_meta?.applied ? "已发简历" : "发送简历"}
                        </button>
                        <button
                          className="action-pill blue"
                          disabled={Boolean(busyAction)}
                          onClick={() => handleBossQuickAction("exchange_wechat")}
                        >
                          <MessageCircle size={13} /> {current.boss_meta?.wechat_requested ? "已请求微信" : "交换微信"}
                        </button>
                        <button
                          className="action-pill"
                          disabled={Boolean(busyAction)}
                          onClick={() => handleBossQuickAction("sync_chat")}
                        >
                          <RefreshCw size={12} className={busyAction === "sync_chat" ? "spin" : ""} /> 同步 Boss 消息
                        </button>
                        <button
                          className="action-pill"
                          disabled={Boolean(busyAction)}
                          onClick={handleAiDraft}
                        >
                          <Sparkles size={12} /> AI 写话术
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          className="action-pill purple"
                          disabled={Boolean(busyAction)}
                          onClick={handleAiDraft}
                        >
                          <Sparkles size={13} /> AI 写求职邮件
                        </button>
                        <button
                          className="action-pill blue"
                          disabled={Boolean(busyAction)}
                          onClick={() => handleSendEmail()}
                        >
                          <Mail size={13} /> 发送邮件 (附简历)
                        </button>
                        <button
                          className="action-pill"
                          disabled={Boolean(busyAction)}
                          onClick={async () => {
                            setBusyAction("research");
                            try {
                              await api.triggerResearch(current.id, false);
                              showToast("已启动联网背调");
                              await refresh();
                            } finally {
                              setBusyAction(null);
                            }
                          }}
                        >
                          <FlaskConical size={12} /> 联网查背景
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <div className="dialog-box">
                  {(!isBossCard && emailMode) ? (
                    <div className="email-header-bar">
                      <label className="email-field email-field-to">
                        <span>收件人</span>
                        <input
                          value={emailTo}
                          onChange={(e) => setEmailTo(e.target.value)}
                          placeholder="hr@company.com"
                        />
                      </label>
                      <label className="email-field email-field-subject">
                        <span>主题</span>
                        <input
                          value={emailSubject}
                          onChange={(e) => setEmailSubject(e.target.value)}
                        />
                      </label>
                      <span className="badge emerald">
                        {snapshot.runtime.smtp_configured ? "SMTP 直发就绪" : "自动打包 .eml + 附件"}
                      </span>
                    </div>
                  ) : null}

                  <textarea
                    ref={inputRef}
                    className="dialog-textarea"
                    rows={2}
                    maxLength={2000}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        void handlePrimarySubmit();
                      }
                    }}
                    placeholder={
                      !isBossCard && emailMode
                        ? "直接输入邮件正文（后端自动处理收件人、主题与简历附件；或点上方「AI 写求职邮件」）…"
                        : senderRole === "recruiter"
                          ? "粘贴对方 / HR 的回复内容，记入对话历史…"
                          : "输入下一段对话、备注，或留空点右侧直接转入跟进中…"
                    }
                  />

                  <div className="dialog-footer">
                    <div className="dialog-tools">
                      <button
                        type="button"
                        className="tool-chip"
                        onClick={() => fileInputRef.current?.click()}
                        title="点击上传或更换 PDF/DOCX 简历附件（保存在 profile/）"
                      >
                        <Paperclip size={12} />
                        附件: {primaryResume ? primaryResume.filename : "cv.md (点击上传PDF)"}
                      </button>

                      {!isBossCard ? (
                        <button
                          type="button"
                          className={`tool-chip ${emailMode ? "active" : ""}`}
                          onClick={() => setEmailMode((v) => !v)}
                        >
                          <Mail size={12} /> {emailMode ? "邮件模式" : "切换普通对话"}
                        </button>
                      ) : null}

                      {(!emailMode || isBossCard) ? (
                        <>
                          <button
                            type="button"
                            className={`tool-chip ${senderRole === "recruiter" ? "active" : ""}`}
                            onClick={() =>
                              setSenderRole((r) => (r === "me" ? "recruiter" : "me"))
                            }
                          >
                            <MessageSquare size={12} />
                            {senderRole === "recruiter" ? "正在记对方消息" : "我方发言"}
                          </button>
                          <button
                            type="button"
                            className={`tool-chip purple ${askAiOnSend ? "active" : ""}`}
                            onClick={() => setAskAiOnSend((v) => !v)}
                          >
                            <Sparkles size={11} /> AI 帮回复
                          </button>
                        </>
                      ) : null}
                    </div>

                    <div className="dialog-submit-group">
                      <span className="char-counter">{draft.length}/2000</span>
                      <button
                        type="button"
                        className={`send-primary-btn ${
                          current.stage === "99_archive"
                            ? ""
                            : !isBossCard && emailMode && draft.trim()
                              ? "blue"
                              : draft.trim()
                                ? ""
                                : "emerald"
                        }`}
                        disabled={Boolean(busyAction)}
                        onClick={() => handlePrimarySubmit()}
                      >
                        {busyAction === "send" || busyAction === "send_email" ? (
                          <Loader2 size={13} className="spin" />
                        ) : current.stage === "99_archive" ? (
                          <RotateCcw size={13} />
                        ) : draft.trim() ? (
                          <Send size={13} />
                        ) : (
                          <Check size={13} />
                        )}
                        {current.stage === "99_archive"
                          ? "恢复处理"
                          : !isBossCard && emailMode && draft.trim()
                            ? "发送邮件"
                            : draft.trim()
                              ? "发送记录"
                              : "入池跟进"}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
              ) : (
              <div className="slim-triage-bar">
                <div className="action-pills-group">
                  <button
                    className="action-pill reject"
                    disabled={Boolean(busyAction)}
                    onClick={() => handleReject(false)}
                  >
                    <X size={13} /> 不考虑 · 自动过滤
                  </button>
                  <button
                    className="action-pill"
                    disabled={Boolean(busyAction)}
                    onClick={() => handleReject(true)}
                  >
                    <Ban size={12} /> 屏蔽公司
                  </button>
                </div>

                <div className="action-pills-group">
                  {current.stage !== "99_archive" ? (
                    <>
                      <button
                        type="button"
                        className={`action-pill ${current.pool_tier === "warmup" ? "blue" : ""}`}
                        disabled={Boolean(busyAction)}
                        onClick={() => handleSetTier(current.pool_tier === "warmup" ? "normal" : "warmup")}
                        title="标为早期练手候选，同步到 data/pool/warmup.md"
                      >
                        <Target size={13} /> {current.pool_tier === "warmup" ? "已标练手" : "练手候选"}
                      </button>
                      <button
                        type="button"
                        className={`action-pill ${current.pool_tier === "target" || current.status === "watching" ? "purple" : ""}`}
                        disabled={Boolean(busyAction)}
                        onClick={() =>
                          handleSetTier(
                            current.pool_tier === "target" || current.status === "watching" ? "normal" : "target",
                          )
                        }
                        title="保护重点公司并暂存，后续优先跟进，且不触发 3 次拒岗自动屏蔽"
                      >
                        <Star size={13} />{" "}
                        {current.pool_tier === "target" || current.status === "watching" ? "移出暂存" : "重点暂存"}
                      </button>
                    </>
                  ) : null}
                  <button
                    type="button"
                    className={`send-primary-btn ${current.stage === "99_archive" ? "" : "emerald"}`}
                    disabled={Boolean(busyAction)}
                    onClick={() => handlePrimarySubmit()}
                  >
                    {current.stage === "99_archive" ? <RotateCcw size={13} /> : <Check size={13} />}
                    {current.stage === "99_archive" ? "恢复处理" : "入池跟进"}
                  </button>
                </div>
              </div>
              )}
            </>
          )}
          </div>
          )}
        </main>
      </div>

      {showAdd ? (
        <QuickAddModal onClose={() => setShowAdd(false)} onDone={refresh} onToast={showToast} />
      ) : null}

      {toast ? <div className="toast">{toast}</div> : null}
    </div>
  );
}
