import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";
import type { ProviderPackageStatus, ProviderType, StateSnapshot } from "../types";

interface Props {
  snapshot: StateSnapshot;
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
}

export function ProvidersPanel({ snapshot, onRefresh, onToast }: Props) {
  const [packages, setPackages] = useState<ProviderPackageStatus[]>([]);
  const [loadingPkgs, setLoadingPkgs] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [showRegister, setShowRegister] = useState(false);
  const [bossStatus, setBossStatus] = useState<{
    runtime: { available: boolean; binary: string; version: string; error?: string };
    circuit: { status: "closed" | "open"; reason?: string; recovery_action?: string } | null;
  } | null>(null);
  const [regForm, setRegForm] = useState({
    id: "",
    name: "",
    repo_url: "",
    install_type: "git_uv_requirements",
    install_dir: "",
    description: "",
    install_now: true,
  });

  const loadPackages = async () => {
    setLoadingPkgs(true);
    try {
      const [pkgRes, bStatus] = await Promise.all([
        api.getPackages(),
        api.getBossStatus().catch(() => null),
      ]);
      setPackages(pkgRes.packages);
      if (bStatus) setBossStatus({ runtime: bStatus.runtime, circuit: bStatus.circuit });
    } catch (err) {
      onToast(`Failed to inspect packages: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingPkgs(false);
    }
  };

  useEffect(() => {
    void loadPackages();
  }, []);

  const handleInstall = async (id: string) => {
    setBusyKey(`install:${id}`);
    try {
      const res = await api.installPackage(id);
      onToast(res.ok ? `已安装 / 更新 ${id}` : `安装失败: ${res.error}`);
      await loadPackages();
      await onRefresh();
    } catch (err) {
      onToast(`Install error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRunRule = async (provider: ProviderType, ruleId: string) => {
    setBusyKey(`rule:${ruleId}`);
    try {
      const res = await api.runProviders({ provider, rule_id: ruleId, evaluate_queue: true });
      const first = (res.ruleResults[0] as { fetched?: number; ingested?: number; error?: string } | undefined);
      onToast(
        first?.error
          ? `规则 ${ruleId} 执行异常: ${first.error}`
          : `规则 ${ruleId} 完成：抓取 ${first?.fetched ?? 0} 条，新增 ${first?.ingested ?? 0} 条`,
      );
      await onRefresh();
    } catch (err) {
      onToast(`Run failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!regForm.id || !regForm.name || !regForm.repo_url) return;
    setBusyKey("register");
    try {
      await api.registerPackage({
        ...regForm,
        install_dir: regForm.install_dir || `vendor/${regForm.id}`,
      });
      setShowRegister(false);
      setRegForm({
        id: "",
        name: "",
        repo_url: "",
        install_type: "git_uv_requirements",
        install_dir: "",
        description: "",
        install_now: true,
      });
      onToast("Registered open-source provider package");
      await loadPackages();
      await onRefresh();
    } catch (err) {
      onToast(`Register failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const bossCircuit =
    snapshot.provider_state.circuits["boss_ego_lite"] ??
    snapshot.provider_state.circuits["boss_agent_cli"];
  const upworkCircuit = snapshot.provider_state.circuits["upwork_ego_lite"];
  const bossLimits = snapshot.providers_config.boss_ego_lite.global_limits;
  const upworkLimits = snapshot.providers_config.upwork_ego_lite?.global_limits;
  const allProviderBlocks: Array<{
    provider: ProviderType;
    title: string;
    subtitle: string;
    rules: StateSnapshot["providers_config"]["hiring_radar"]["rules"];
  }> = [
    {
      provider: "freelance_feeds",
      title: "副业项目 · 公开 API 源（海外 + 国内）",
      subtitle: "零风控直连 HN Freelancer、GitHub Bounties、RemoteOK/WWR、V2EX、电鸭社区，自动按副业预算与 AI 契合度筛选",
      rules: snapshot.providers_config.freelance_feeds?.rules ?? [],
    },
    {
      provider: "upwork_ego_lite",
      title: "Upwork（Ego Lite 拟人浏览器通道）",
      subtitle: `复用本机 Ego Lite 会话扫描海外高客单价项目 · 间隔 ${(upworkLimits?.jitter_sec ?? [8, 16]).join("-")}s · 遇登录或 Cloudflare 自动熔断交人工`,
      rules: snapshot.providers_config.upwork_ego_lite?.rules ?? [],
    },
    {
      provider: "boss_ego_lite",
      title: "Ego Lite（Boss 直聘拟人浏览）",
      subtitle: `真实浏览器会话 + 滚动/停顿/逐字输入 · 每日详情上限 <= ${bossLimits.max_details_per_day} · 间隔 ${bossLimits.jitter_sec.join("-")}s`,
      rules: snapshot.providers_config.boss_ego_lite.rules,
    },
    {
      provider: "hiring_radar",
      title: "Hiring-Radar（官网 ATS）",
      subtitle: "免登录扫描 24 种全球 ATS 及 170 家国内企业招聘官网（飞书/Moka/北森）",
      rules: snapshot.providers_config.hiring_radar.rules,
    },
    {
      provider: "csv_import",
      title: "CSV 批量导入",
      subtitle: `监控 ${snapshot.providers_config.csv_import.watch_dir}，按字段映射自动入库`,
      rules: snapshot.providers_config.csv_import.rules,
    },
    {
      provider: "url_watch",
      title: "URL / RSS 订阅",
      subtitle: "直连招聘页与 RSS 源，基于 ETag 与内容哈希做增量去重",
      rules: snapshot.providers_config.url_watch.rules,
    },
  ];

  return (
    <div className="page-content">
      {/* Open-Source Provider Installer */}
      <div className="section-card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 12 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 14.5 }}>开源采集组件（vendor/ 目录）</h3>
            <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
              从 GitHub 安装、更新并检测外部开源 CLI 采集器状态。
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn btn-xs" onClick={loadPackages} disabled={loadingPkgs}>
              <RefreshCw size={13} className={loadingPkgs ? "spin" : ""} /> 健康检查
            </button>
            <button className="btn btn-primary btn-xs" onClick={() => setShowRegister((v) => !v)}>
              <Plus size={13} /> 注册开源源
            </button>
          </div>
        </div>

        {showRegister ? (
          <form
            onSubmit={handleRegister}
            style={{
              background: "var(--canvas)",
              border: "1px solid var(--border)",
              borderRadius: 9,
              padding: 12,
              marginBottom: 14,
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div className="form-grid">
              <div className="field">
                <label>组件 ID（英文标识）</label>
                <input
                  className="input"
                  required
                  value={regForm.id}
                  onChange={(e) => setRegForm({ ...regForm, id: e.target.value })}
                  placeholder="如 findjobs-agent"
                />
              </div>
              <div className="field">
                <label>显示名称</label>
                <input
                  className="input"
                  required
                  value={regForm.name}
                  onChange={(e) => setRegForm({ ...regForm, name: e.target.value })}
                  placeholder="如 FindJobs Agent"
                />
              </div>
              <div className="field">
                <label>GitHub 仓库地址</label>
                <input
                  className="input"
                  required
                  value={regForm.repo_url}
                  onChange={(e) => setRegForm({ ...regForm, repo_url: e.target.value })}
                  placeholder="https://github.com/org/repo.git"
                />
              </div>
              <div className="field">
                <label>安装方式</label>
                <select
                  className="select"
                  value={regForm.install_type}
                  onChange={(e) => setRegForm({ ...regForm, install_type: e.target.value })}
                >
                  <option value="git_uv_requirements">git_uv_requirements（Python + requirements.txt）</option>
                  <option value="git_uv_sync">git_uv_sync（Python + pyproject.toml / uv）</option>
                  <option value="git_npm">git_npm（Node / npm）</option>
                  <option value="git_only">git_only（仅克隆）</option>
                </select>
              </div>
            </div>
            <div className="field">
              <label>说明</label>
              <input
                className="input"
                value={regForm.description}
                onChange={(e) => setRegForm({ ...regForm, description: e.target.value })}
                placeholder="该开源工具采集哪类机会或资讯"
              />
            </div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={regForm.install_now}
                  onChange={(e) => setRegForm({ ...regForm, install_now: e.target.checked })}
                />
                立即克隆并安装到 vendor/
              </label>
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="btn btn-xs" onClick={() => setShowRegister(false)}>取消</button>
                <button type="submit" className="btn btn-primary btn-xs" disabled={busyKey === "register"}>
                  {busyKey === "register" ? "安装中…" : "保存并安装"}
                </button>
              </div>
            </div>
          </form>
        ) : null}

        <div className="grid-2">
          {packages.map((pkg) => (
            <div
              key={pkg.spec.id}
              style={{
                border: "1px solid var(--border)",
                borderRadius: 10,
                padding: 13,
                background: "var(--stage)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                <div>
                  <div style={{ fontWeight: 700, fontSize: 14 }}>{pkg.spec.name}</div>
                  <div style={{ fontSize: 11.5, color: "var(--muted)", fontFamily: "var(--font-mono)" }}>
                    {pkg.spec.install_dir} · {pkg.spec.install_type}
                  </div>
                </div>
                <span className={`badge ${pkg.installed && pkg.healthy ? "emerald" : "crimson"}`}>
                  {pkg.installed && pkg.healthy ? (
                    <><CheckCircle2 size={12} /> 就绪</>
                  ) : (
                    <><AlertTriangle size={12} /> {pkg.installed ? "待检查" : "未安装"}</>
                  )}
                </span>
              </div>
              <div style={{ fontSize: 12.2, color: "var(--ink-soft)" }}>{pkg.spec.description}</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                <span className="badge mono">{pkg.version_or_detail}</span>
                {pkg.auth_status === "auth_required" ? (
                  <span className="badge amber">需人工处理登录/验证</span>
                ) : pkg.auth_status === "ready" ? (
                  <span className="badge emerald">登录态有效</span>
                ) : null}
              </div>
              {pkg.auth_hint ? (
                <div style={{ fontSize: 11.2, color: "var(--amber)", fontFamily: "var(--font-mono)" }}>
                  Hint: {pkg.auth_hint}
                </div>
              ) : null}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingTop: 4 }}>
                <a
                  href={pkg.spec.repo_url}
                  target="_blank"
                  rel="noreferrer"
                  style={{ fontSize: 11.5, color: "var(--blue)" }}
                >
                  {pkg.spec.repo_url}
                </a>
                <button
                  className="btn btn-xs"
                  disabled={busyKey === `install:${pkg.spec.id}`}
                  onClick={() => handleInstall(pkg.spec.id)}
                >
                  {busyKey === `install:${pkg.spec.id}` ? (
                    <Loader2 size={12} className="spin" />
                  ) : (
                    <Download size={12} />
                  )}
                  {pkg.installed ? "更新 / 校验" : "立即安装"}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Ego Lite Runtime Card (replaces boss-agent-cli) */}
      <div className="section-card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 14.5 }}>Ego Lite 拟人浏览器通道（Boss 直聘）</h3>
            <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
              已停用 boss-agent-cli 与 cURL 导入，改为直接通过 Ego Lite 使用你的真实登录会话，模拟浏览滚动、阅读停顿与逐字输入。遇到登录或验证码会立即停下并移交人工处理。
            </div>
          </div>
          <span className={`badge ${bossStatus?.runtime.available ? "emerald" : "amber"}`}>
            {bossStatus?.runtime.available ? (
              <><CheckCircle2 size={12} /> 就绪</>
            ) : (
              <><AlertTriangle size={12} /> 待检测</>
            )}
          </span>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
          <span className="badge mono">{bossStatus?.runtime.version ?? "检测中…"}</span>
          <span className="badge mono">binary: {snapshot.providers_config.boss_ego_lite.ego_binary}</span>
          <span className="badge mono">详情上限: {bossLimits.max_details_per_day}/天</span>
          <span className="badge mono">停顿间隔: {bossLimits.jitter_sec.join("-")}s</span>
          <span className="badge mono">任务后退出 App: {bossLimits.quit_app_after_task ? "开启" : "关闭"}</span>
        </div>
      </div>

      {/* Circuit Breaker Notice for Boss */}
      {bossCircuit?.status === "open" ? (
        <div className="banner-alert" style={{ margin: 0 }}>
          <div>
            <strong>Boss (Ego Lite) 熔断器已开启：</strong> {bossCircuit.reason}
            {bossCircuit.recovery_action ? (
              <div style={{ fontSize: 11.5, marginTop: 4, opacity: 0.9 }}>{bossCircuit.recovery_action}</div>
            ) : null}
          </div>
          <button
            className="btn btn-xs"
            onClick={async () => {
              await api.resetBossCircuit();
              onToast("已重置 Boss (Ego Lite) 熔断器");
              await onRefresh();
            }}
          >
            <ShieldCheck size={13} /> 重置熔断
          </button>
        </div>
      ) : null}

      {/* Circuit Breaker Notice for Upwork */}
      {upworkCircuit?.status === "open" ? (
        <div className="banner-alert" style={{ margin: 0 }}>
          <div>
            <strong>Upwork (Ego Lite) 熔断器已开启：</strong> {upworkCircuit.reason}
            {upworkCircuit.recovery_action ? (
              <div style={{ fontSize: 11.5, marginTop: 4, opacity: 0.9 }}>{upworkCircuit.recovery_action}</div>
            ) : null}
          </div>
          <button
            className="btn btn-xs"
            onClick={async () => {
              await api.resetUpworkCircuit();
              onToast("已重置 Upwork (Ego Lite) 熔断器");
              await onRefresh();
            }}
          >
            <ShieldCheck size={13} /> 重置 Upwork 熔断
          </button>
        </div>
      ) : null}

      {/* Per-Provider Declarative Selection Rules */}
      <div className="grid-2">
        {allProviderBlocks.map((block) => (
          <div className="section-card" key={block.provider}>
            <div style={{ marginBottom: 10 }}>
              <h3 style={{ margin: 0 }}>{block.title}</h3>
              <div style={{ fontSize: 11.8, color: "var(--muted)", marginTop: 2 }}>{block.subtitle}</div>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {block.rules.length === 0 ? (
                <div className="empty-col">config/providers.yml 中暂未配置规则</div>
              ) : (
                block.rules.map((rule) => {
                  const last = snapshot.provider_state.last_run_summary[rule.id];
                  return (
                    <div className="rule-row" key={rule.id}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 700, fontSize: 12.8 }}>
                          {rule.name}{" "}
                          <span className="badge mono" style={{ marginLeft: 4 }}>{rule.id}</span>
                        </div>
                        <div className="opp-meta" style={{ marginTop: 4 }}>
                          <span className="badge blue">{rule.track}</span>
                          {block.provider === "boss_ego_lite" || block.provider === "boss_agent_cli" ? (
                            <span className={`badge ${rule.source_mode === "chat_inbox" ? "purple" : "emerald"}`}>
                              {rule.source_mode === "chat_inbox" ? "消息列表 · chat_inbox" : "岗位扫描 · search"}
                            </span>
                          ) : null}
                          {block.provider === "freelance_feeds" && typeof rule.source === "string" ? (
                            <span className="badge emerald">{rule.source}</span>
                          ) : null}
                          <span className="badge mono">{rule.schedule}</span>
                          <span className={`badge ${rule.enabled ? "emerald" : ""}`}>
                            {rule.enabled ? "已启用" : "已暂停"}
                          </span>
                        </div>
                        {last ? (
                          <div style={{ fontSize: 11, color: last.error ? "var(--crimson)" : "var(--muted)", marginTop: 4 }}>
                            上次运行：抓取 {last.fetched}，新增 {last.ingested}，合并 {last.cross_merged}
                            {last.error ? ` · ${last.error.slice(0, 90)}` : ""}
                          </div>
                        ) : null}
                      </div>
                      <button
                        className="btn btn-primary btn-xs"
                        disabled={busyKey === `rule:${rule.id}`}
                        onClick={() => handleRunRule(block.provider, rule.id)}
                      >
                        {busyKey === `rule:${rule.id}` ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
                        运行
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
