import { FileSpreadsheet, Plus, X } from "lucide-react";
import { useState } from "react";
import { api } from "../api";

interface Props {
  onClose: () => void;
  onDone: () => Promise<void>;
  onToast: (msg: string) => void;
}

export function QuickAddModal({ onClose, onDone, onToast }: Props) {
  const [mode, setMode] = useState<"manual" | "csv">("manual");
  const [busy, setBusy] = useState(false);

  const [company, setCompany] = useState("");
  const [title, setTitle] = useState("");
  const [city, setCity] = useState("Hangzhou");
  const [salary, setSalary] = useState("");
  const [url, setUrl] = useState("");
  const [track, setTrack] = useState("active_job_search");
  const [priority, setPriority] = useState("high");
  const [description, setDescription] = useState("");

  const [csvName, setCsvName] = useState("referrals.csv");
  const [csvText, setCsvText] = useState(
    "Company,Role,Location,Salary,Link,Notes\nMiniMax,Staff AI Agent Runtime Engineer,Shanghai,60-90K,https://example.com/role,Direct referral from infra lead",
  );

  const submitManual = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!company.trim() || !title.trim()) return;
    setBusy(true);
    try {
      await api.addManual({ company, title, city, salary, url, track, priority, description });
      onToast(`已录入并完成评估: ${company} — ${title}`);
      await onDone();
      onClose();
    } catch (err) {
      onToast(`录入失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const submitCsv = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!csvText.trim()) return;
    setBusy(true);
    try {
      const res = await api.importCsv(csvName, csvText);
      onToast(`已保存 ${res.filename} 至 data/inputs/csv/ 并完成导入`);
      await onDone();
      onClose();
    } catch (err) {
      onToast(`CSV 导入失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ fontWeight: 700, fontSize: 15 }}>录入机会 / 内推信息 / CSV 批量导入</div>
          <button className="btn btn-xs" onClick={onClose}><X size={14} /></button>
        </div>

        <div className="nav-tabs" style={{ alignSelf: "flex-start" }}>
          <button className={`nav-tab ${mode === "manual" ? "active" : ""}`} onClick={() => setMode("manual")}>
            <Plus size={13} /> 手动录入 / 链接
          </button>
          <button className={`nav-tab ${mode === "csv" ? "active" : ""}`} onClick={() => setMode("csv")}>
            <FileSpreadsheet size={13} /> 导入 CSV
          </button>
        </div>

        {mode === "manual" ? (
          <form onSubmit={submitManual} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="form-grid">
              <div className="field">
                <label>公司 / 组织 *</label>
                <input className="input" required value={company} onChange={(e) => setCompany(e.target.value)} placeholder="如：MiniMax / 腾讯" />
              </div>
              <div className="field">
                <label>岗位 / 机会标题 *</label>
                <input className="input" required value={title} onChange={(e) => setTitle(e.target.value)} placeholder="如：AI Agent 运行时架构师" />
              </div>
              <div className="field">
                <label>城市 / 远程</label>
                <input className="input" value={city} onChange={(e) => setCity(e.target.value)} />
              </div>
              <div className="field">
                <label>薪资范围</label>
                <input className="input" value={salary} onChange={(e) => setSalary(e.target.value)} placeholder="如：55-80K·15薪" />
              </div>
              <div className="field">
                <label>赛道分类</label>
                <select className="select" value={track} onChange={(e) => setTrack(e.target.value)}>
                  <option value="side_hustle_global">海外副业 / 远程项目 (side_hustle_global)</option>
                  <option value="side_hustle_cn">国内副业 / 定制开发 (side_hustle_cn)</option>
                  <option value="active_job_search">主动求职 (active_job_search)</option>
                  <option value="market_benchmark">市场对标 (market_benchmark)</option>
                  <option value="strategic_company_watch">重点公司关注 (strategic_company_watch)</option>
                  <option value="global_opportunities">全球远程机会 (global_opportunities)</option>
                </select>
              </div>
              <div className="field">
                <label>优先级</label>
                <select className="select" value={priority} onChange={(e) => setPriority(e.target.value)}>
                  <option value="watchlist_override">优先展示（跳过评分阈值）</option>
                  <option value="high">高</option>
                  <option value="normal">普通</option>
                </select>
              </div>
            </div>
            <div className="field">
              <label>原始链接</label>
              <input className="input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://..." />
            </div>
            <div className="field">
              <label>岗位描述 / 内推说明</label>
              <textarea className="textarea" rows={5} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="粘贴 JD、社区帖子或内推信息…" />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn" onClick={onClose}>取消</button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? "录入中…" : "录入并打分"}
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={submitCsv} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="field">
              <label>CSV 文件名（保存至 data/inputs/csv/）</label>
              <input className="input" value={csvName} onChange={(e) => setCsvName(e.target.value)} />
            </div>
            <div className="field">
              <label>CSV 内容</label>
              <textarea className="textarea" style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }} rows={8} value={csvText} onChange={(e) => setCsvText(e.target.value)} />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn" onClick={onClose}>取消</button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? "导入中…" : "保存 CSV 并导入"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
