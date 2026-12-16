import { useEffect, useState } from "react";
import { api } from "./agent-runtime";
import { writeLocation } from "./navigation";
import "./cohort-card.css";

// 按条件找患者的结果卡片。模型只拿到条件和汇总；这里用同一组条件在本机
// 重新查询，显示姓名并可打开档案。重新查询也反映档案的最新状态。
const STATUS = { match: "符合", unclear: "待核对", mismatch: "不符合" };
const GENDER = { male: "男", female: "女" };

function openPatient(id) {
  writeLocation("patients", { id, tab: "overview" });
  window.dispatchEvent(new PopStateEvent("popstate"));
}

// 一人一行的表格：身份、诊断、在用药、末次就诊、各检验最近一次结果和每条条件的依据。
export function cohortCsv(data, rows) {
  const labKeys = [...new Set(rows.flatMap((row) => Object.keys(row.latestLabs || {})))].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
  const conditions = data.spec?.conditions || [];
  const head = ["姓名", "患者编号", "性别", "出生年", "电话", "分组", "结果", "诊断", "在用药物", "末次就诊", ...labKeys.map((key) => `最近 ${key}`), ...conditions.map((c, i) => `条件${i + 1} ${c.description || c.label}`)];
  const lines = rows.map((row) => [row.name, row.patientNumber, GENDER[row.gender] || "", row.birthYear || "", row.phone || "", (row.groups || []).join("；"), STATUS[row.status],
    (row.diagnoses || []).join("；"), (row.medications || []).join("；"), row.lastVisit || "", ...labKeys.map((key) => row.latestLabs?.[key] ?? ""),
    ...conditions.map((_, i) => { const r = row.results.find((item) => item.index === i); return r ? `${r.verdictLabel}：${r.evidence}` : ""; })]);
  // 以 = + - @ 开头的单元格前加单引号，避免表格软件当成公式执行。
  const cell = (value) => { const text = String(value ?? ""); const safe = /^[=+\-@]/.test(text) ? `'${text}` : text; return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe; };
  return "\ufeff" + [head, ...lines].map((line) => line.map(cell).join(",")).join("\n");
}

export function CohortCard({ artifact, variant, onOpen, manual = false }) {
  const [groupName, setGroupName] = useState(""), [acting, setActing] = useState(false), [notice, setNotice] = useState("");
  const [data, setData] = useState(null),
    [error, setError] = useState(""),
    [filter, setFilter] = useState("match"),
    [showMismatch, setShowMismatch] = useState(false);
  const spec = artifact?.spec;
  useEffect(() => {
    if (!spec || variant === "teaser") return;
    let alive = true;
    setError("");
    api("/api/cohort/query", "POST", { spec, includeMismatch: showMismatch, detail: true })
      .then((value) => alive && setData(value))
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [spec, variant, showMismatch]);
  if (!spec) return null;
  const counts = (variant === "teaser" ? null : data?.counts) || artifact.counts || {};
  const conditions = spec.conditions || [];
  const summary = (
    <p className="cohort-counts">
      共 {counts.total ?? 0} 位患者：<strong>符合 {counts.match ?? 0}</strong> · 待核对 {counts.unclear ?? 0} · 不符合 {counts.mismatch ?? 0}
    </p>
  );
  if (variant === "teaser")
    return (
      <section className="cohort-card" aria-label="按条件找患者">
        <header>
          <span className="cohort-eyebrow">按条件找患者 · 待复核</span>
          <h3>{spec.title}</h3>
        </header>
        {summary}
        <ul className="cohort-conditions">
          {conditions.map((c, i) => (
            <li key={i}>{c.description || c.label}</li>
          ))}
        </ul>
        {onOpen && (
          <button type="button" onClick={onOpen}>
            查看患者名单与判断依据
          </button>
        )}
      </section>
    );
  const rows = (data?.rows || []).filter((row) => filter === "all" || row.status === filter);
  const matched = (data?.rows || []).filter((row) => row.status === "match");
  const exportRows = () => {
    const url = URL.createObjectURL(new Blob([cohortCsv(data, rows)], { type: "text/csv;charset=utf-8" }));
    const link = Object.assign(document.createElement("a"), { href: url, download: `${spec.title.replace(/[\\/:*?"<>|]/g, " ").slice(0, 40) || "患者名单"}.csv` });
    link.click();
    URL.revokeObjectURL(url);
    setNotice(`已导出当前列出的 ${rows.length} 位患者。表格含姓名和电话，请只保存在本机或受控的位置。`);
  };
  // 把“符合”的患者加入分组：逐位更新（带档案版本号），别处改过的会报出来。
  const addToGroup = async () => {
    const name = groupName.trim();
    if (!name || acting) return;
    setActing(true); setNotice(""); setError("");
    try {
      const current = new Map((await api("/api/patients?summary=1")).patients.map((p) => [p.id, p]));
      let added = 0, already = 0;
      const failed = [];
      for (const row of matched) {
        const p = current.get(row.patientId);
        if (!p) continue;
        if ((p.groups || []).includes(name)) { already++; continue; }
        try { await api(`/api/patients/${p.id}`, "PATCH", { expectedRevision: p.revision, groups: [...(p.groups || []), name] }); added++; }
        catch (err) { failed.push(`${p.name}（${err.message}）`); }
      }
      setNotice(`已把 ${added} 位加入分组「${name}」${already ? `，${already} 位原本就在组里` : ""}${failed.length ? `；${failed.length} 位失败：${failed.join("、")}` : ""}。在「患者」列表点分组名即可再次查看。`);
    } catch (err) { setError(err.message); }
    finally { setActing(false); }
  };
  return (
    <section className="cohort-card" aria-label="按条件找患者">
      <header>
        <span className="cohort-eyebrow">{manual ? "查找结果" : "按条件找患者 · 待复核"}</span>
        <h3>{spec.title}</h3>
      </header>
      <details open className="cohort-spec">
        <summary>{manual ? "筛选条件" : "筛选条件（助手根据你的描述整理，请核对口径）"}</summary>
        <ol>
          {conditions.map((c, i) => {
            const tally = data?.perCondition?.[i];
            return (
              <li key={i}>
                <span>{c.description || c.label}</span>
                {c.label && c.description && c.label !== c.description && <small>原文：{c.label}</small>}
                {tally && (
                  <small>
                    符合 {tally.met} · 不符合 {tally.not_met} · 待核对 {tally.unknown}
                  </small>
                )}
              </li>
            );
          })}
        </ol>
      </details>
      {summary}
      <p className="cohort-note">缺资料、单位不同或只有出生年份在边界上的患者列为“待核对”，不当作不符合。名单是初筛草稿，不能直接作为入组或诊疗决定。</p>
      {error && <p role="alert">{error}</p>}
      {!data && !error && <p role="status">正在按条件查询本机患者档案…</p>}
      {data && (
        <>
          <div className="cohort-filter" role="group" aria-label="按结果筛选">
            {[["match", "符合"], ["unclear", "待核对"], ...(showMismatch ? [["mismatch", "不符合"]] : []), ["all", "全部"]].map(([key, label]) => (
              <button type="button" key={key} aria-pressed={filter === key} className={filter === key ? "" : "secondary"} onClick={() => setFilter(key)}>
                {label}
              </button>
            ))}
            <label>
              <input type="checkbox" checked={showMismatch} onChange={(e) => setShowMismatch(e.target.checked)} />
              同时列出不符合的患者
            </label>
          </div>
          {rows.length ? (
            <table className="cohort-table">
              <thead>
                <tr>
                  <th scope="col">患者</th>
                  <th scope="col">结果</th>
                  <th scope="col">需要核对的条件</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const open = row.results.filter((r) => r.verdict !== "met");
                  return (
                    <tr key={row.patientId}>
                      <td>
                        <button type="button" className="text-button" onClick={() => openPatient(row.patientId)}>
                          {row.name || "未命名患者"}
                        </button>
                        <small>
                          {[row.patientNumber, GENDER[row.gender], row.birthYear ? `${row.birthYear} 年生` : ""].filter(Boolean).join(" · ")}
                        </small>
                      </td>
                      <td>
                        <span className={`cohort-status ${row.status}`}>{STATUS[row.status]}</span>
                      </td>
                      <td>
                        {open.length ? (
                          <ul>
                            {open.map((r) => (
                              <li key={r.index}>
                                第 {r.index + 1} 条{r.verdictLabel}：{r.evidence}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <details>
                            <summary>全部条件符合</summary>
                            <ul>
                              {row.results.map((r) => (
                                <li key={r.index}>
                                  第 {r.index + 1} 条：{r.evidence}
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <p>这一类没有患者。</p>
          )}
          <div className="cohort-actions">
            <button type="button" className="secondary" disabled={!rows.length} onClick={exportRows}>导出当前名单（表格）</button>
            <label>把符合的 {matched.length} 位加入分组<input value={groupName} maxLength={40} placeholder="分组名" disabled={acting || !matched.length} onChange={(e) => setGroupName(e.target.value)} /></label>
            <button type="button" className="secondary" disabled={acting || !matched.length || !groupName.trim()} onClick={addToGroup}>{acting ? "正在加入…" : "加入分组"}</button>
          </div>
          {notice && <p className="cohort-note" role="status">{notice}</p>}
          {data.truncated && <p className="cohort-note">名单较长，只显示前 500 位。</p>}
          <p className="cohort-note">按 {new Date(data.evaluatedAt).toLocaleString("zh-CN")} 的档案查询。</p>
        </>
      )}
    </section>
  );
}
