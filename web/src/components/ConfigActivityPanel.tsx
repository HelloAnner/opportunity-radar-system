import { Save } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";
import type { StateSnapshot } from "../types";

interface Props {
  snapshot: StateSnapshot;
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
}

export function ConfigActivityPanel({ snapshot, onRefresh, onToast }: Props) {
  const [providersYml, setProvidersYml] = useState("");
  const [blocklistYml, setBlocklistYml] = useState("");
  const [cvMd, setCvMd] = useState("");
  const [rubricYml, setRubricYml] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api
      .getConfig()
      .then((c) => {
        setProvidersYml(c.providers_yml);
        setBlocklistYml(c.blocklist_yml);
        setCvMd(c.cv_md);
        setRubricYml(c.rubric_yml);
      })
      .catch(() => {});
  }, []);

  const saveRules = async () => {
    setBusy(true);
    try {
      await api.saveProvidersConfig(providersYml);
      await onRefresh();
      onToast("已保存 config/providers.yml（已通过校验）");
    } catch (err) {
      onToast(`YAML 格式无效: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const saveProfile = async () => {
    setBusy(true);
    try {
      await api.saveProfileConfig({
        cv_md: cvMd,
        rubric_yml: rubricYml,
        blocklist_yml: blocklistYml,
      });
      await onRefresh();
      onToast("已保存简历、评分规则与屏蔽清单");
    } catch (err) {
      onToast(`保存失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page-content">
      <div className="section-card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <div>
            <h3 style={{ margin: 0 }}>实时流水线活动日志</h3>
            <div style={{ fontSize: 11.5, color: "var(--muted)", fontFamily: "var(--font-mono)", marginTop: 2 }}>
              存储: {snapshot.runtime.storage_mode} · 目录: {snapshot.runtime.data_dir} · LLM: {snapshot.runtime.llm_mode} · Telegram: {snapshot.runtime.telegram_enabled ? "已开启" : "待命"}
            </div>
          </div>
        </div>
        <div className="activity-list" style={{ maxHeight: 280, overflowY: "auto" }}>
          {snapshot.activity.length === 0 ? (
            <div className="empty-col">暂无活动日志。</div>
          ) : (
            snapshot.activity.map((ev) => (
              <div className="activity-row" key={ev.id}>
                <span className="activity-ts">{ev.ts.slice(11, 19)}</span>
                <span className={`badge mono ${ev.type.includes("error") || ev.type.includes("circuit") ? "crimson" : ev.type.includes("research") ? "lavender" : "blue"}`}>
                  {ev.type}
                </span>
                <span>{ev.message}</span>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="grid-2">
        <div className="section-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <h3 style={{ margin: 0 }}>config/providers.yml（分源采集规则）</h3>
            <button className="btn btn-primary btn-xs" disabled={busy} onClick={saveRules}>
              <Save size={12} /> 保存规则
            </button>
          </div>
          <textarea
            className="textarea"
            style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}
            rows={20}
            value={providersYml}
            onChange={(e) => setProvidersYml(e.target.value)}
          />
        </div>

        <div className="section-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <h3 style={{ margin: 0 }}>个人简历、评分标准与屏蔽清单</h3>
            <button className="btn btn-primary btn-xs" disabled={busy} onClick={saveProfile}>
              <Save size={12} /> 保存配置
            </button>
          </div>
          <div className="field">
            <label>profile/cv.md</label>
            <textarea
              className="textarea"
              style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}
              rows={6}
              value={cvMd}
              onChange={(e) => setCvMd(e.target.value)}
            />
          </div>
          <div className="field">
            <label>profile/rubric.yml</label>
            <textarea
              className="textarea"
              style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}
              rows={6}
              value={rubricYml}
              onChange={(e) => setRubricYml(e.target.value)}
            />
          </div>
          <div className="field">
            <label>config/blocklist.yml</label>
            <textarea
              className="textarea"
              style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}
              rows={5}
              value={blocklistYml}
              onChange={(e) => setBlocklistYml(e.target.value)}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
