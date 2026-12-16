import { useRef, useState } from "react";
import { Upload } from "lucide-react";
import { api } from "./agent-runtime";
import { Modal } from "./components";
import { readTableFile } from "./patient-import";
import { useClinicalDraft } from "./clinical-drafts";

const TEMPLATE = "姓名,患者编号,项目,数值,单位,日期\n";
const STATUS_LABEL = {
  ready: "可导入",
  "no-patient": "未匹配患者",
  "same-name": "同名待核对",
  invalid: "需修正",
};
// 检验结果导入：从 LIS/Excel 导出的 CSV 逐行匹配患者，生成档案更新提案；
// 确认仍走患者档案，与「AI 不直写」同一复核轨。
export function LabImportModal({ onClose, onImported, onApplied }) {
  const [text, setText] = useClinicalDraft("lab-import", "text", ""),
    [preview, setPreview] = useClinicalDraft("lab-import", "preview", null),
    [selected, setSelected] = useClinicalDraft("lab-import", "selected", []);
  const [request, setRequest] = useClinicalDraft("lab-import", "request", null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [result, setResult] = useState(null);
  // 预览里逐行核对过的结果，可以在这里一次写入，不必再去待确认里逐人点。
  const [applied, setApplied] = useState(null);
  const confirmAll = async () => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError("");
    let ok = 0;
    const failed = [];
    for (const proposal of result.proposals) {
      try { await api(`/api/pending-actions/${proposal.id}/confirm`, "POST", {}); ok++; }
      catch (err) { failed.push(`${proposal.patientName}（${err.message}）`); }
    }
    setApplied({ ok, failed });
    inFlight.current = false; setBusy(false);
    onApplied?.({ ok, failed });
  };
  const inFlight = useRef(false),
    fileInput = useRef(null);
  const loadFile = async (file) => {
    if (!file) return;
    try {
      setText(await readTableFile(file));
      setPreview(null);
      setResult(null);
      setError("");
    } catch (err) {
      setError(err.message);
    }
  };
  const run = async (commit) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      if (commit) {
        const submission = request.body || {
          text,
          selectedRows: [...selected],
          fingerprint: preview.fingerprint,
          requestId: request.id,
        };
        setRequest({ ...request, body: submission });
        const outcome = await api(
          "/api/patients/lab-import/commit",
          "POST",
          submission,
        );
        setResult(outcome);
        setPreview(null);
        setText("");
        setSelected([]);
        setRequest(null);
        await onImported(outcome);
      } else {
        const outcome = await api("/api/patients/lab-import/preview", "POST", {
          text,
        });
        setPreview(outcome);
        setSelected(
          outcome.rows
            .filter((row) => row.status === "ready")
            .map((row) => row.row),
        );
        if (request?.fingerprint !== outcome.fingerprint)
          setRequest({
            id: crypto.randomUUID(),
            fingerprint: outcome.fingerprint,
          });
      }
    } catch (err) {
      setError(err.message);
      if (err.code && err.code !== "REQUEST_CONFLICT" && request)
        setRequest({ ...request, body: null });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return <Modal title="导入检验结果" wide onClose={() => { if (!busy) onClose(); }}>
    <div className="patient-import">
      {result ? <>
        <p role="status">已为 {result.proposals.length} 位患者生成检验结果提案，共 {result.proposals.reduce((sum, p) => sum + p.labs, 0)} 项。</p>
        <ul className="care-list">{result.proposals.map((p) => <li key={p.id} className="care-card"><b>{p.patientName}</b><span>{p.labs} 项待确认</span></li>)}</ul>
        <p className="muted">{result.note}未导入 {result.skipped} 行（未匹配或需修正）。</p>
        {applied && <p role="status">已写入 {applied.ok} 位患者的档案。{applied.failed.length > 0 && `${applied.failed.length} 位没有写入，仍在右上角「待确认」里：${applied.failed.join("、")}`}</p>}
        <div className="modal-actions">{!applied && result.proposals.length > 0 && <button className="primary" disabled={busy} onClick={confirmAll}>{busy ? "正在写入…" : `刚才已核对，全部写入档案（${result.proposals.length} 位）`}</button>}<button className={applied ? "primary" : "secondary"} disabled={busy} onClick={onClose}>{applied ? "完成" : "稍后在「待确认」里逐个核对"}</button></div>
      </> : !preview ? <>
        <p className="muted">支持 Excel（.xlsx）、CSV 文件，或从 Excel 复制表格粘贴（LIS 导出亦可）。先预览匹配患者，再生成待确认提案；每次最多 500 行。表头须含「项目」「数值」，以及「姓名」或「患者编号」。</p>
        <div className="toolbar-actions"><button className="secondary" disabled={busy} onClick={() => fileInput.current?.click()}><Upload size={14} /> 选择表格文件</button><input ref={fileInput} type="file" accept=".xlsx,.xls,.csv,.tsv,.txt" hidden onChange={(e) => { loadFile(e.target.files?.[0]); e.target.value = ""; }} /></div>
        <label>检验表格文本<textarea rows={10} maxLength={200000} disabled={busy} value={text} onChange={(e) => setText(e.target.value)} placeholder={`${TEMPLATE}可直接粘贴包含表头的 Excel 单元格`} /></label>
        <small className="muted">将按姓名与患者编号匹配现有患者；日期为 YYYY-MM-DD，数值须为数字。同名患者需补充编号区分。提案确认前不会写入档案。</small>
      </> : <>
        <div className="import-summary"><b>{preview.stats.total} 条记录</b><span>{preview.stats.ready} 条可导入</span><span>{preview.stats.noPatient} 条未匹配患者</span><span>{preview.stats.sameName} 条同名待核对</span><span>{preview.stats.invalid} 条需修正</span></div>
        {preview.ignoredColumns?.length > 0 && <p className="muted">已忽略列：{preview.ignoredColumns.join("、")}（不在导入范围内，未读取）</p>}
        <p className="muted">匹配不到患者的行请先建档或补充编号；确认后按患者生成档案更新提案。</p>
        <div className="import-table"><table><thead><tr><th>选择</th><th>行</th><th>患者</th><th>检验</th><th>核对结果</th></tr></thead><tbody>{preview.rows.map((row) => <tr key={row.row}>
          <td><input type="checkbox" aria-label={`选择第 ${row.row} 行`} disabled={busy || Boolean(request?.body) || row.status !== "ready"} checked={selected.includes(row.row)} onChange={(e) => setSelected((prev) => e.target.checked ? [...prev, row.row] : prev.filter((number) => number !== row.row))} /></td>
          <td>{row.row}</td>
          <td><b>{row.patientName || row.name || "未填姓名"}</b><small>{row.matchedPatientNumber || row.patientNumber || "未编号"}{row.patientId ? ` · ${row.patientBirthYear ? `${row.patientBirthYear} 年生` : "出生年未填"}` : ""}</small></td>
          <td>{row.item} {row.value}{row.unit}<small>{row.date}</small></td>
          <td>{row.status === "ready" ? "可导入" : <>{STATUS_LABEL[row.status]}：{row.reason}{row.candidates?.length ? <small>{row.candidates.map((p) => `${p.name} · ${p.patientNumber || "未编号"}`).join("；")}</small> : null}</>}</td>
        </tr>)}</tbody></table></div>
      </>}
      {request?.body && !result && <p role="status">上次提交结果尚未确认。重试将使用原已核对的 {request.body.selectedRows.length} 行；关闭窗口会保留这次重试。需要修改时，请先核对已有提案，再放弃本次输入与重试。</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {!result && <div className="modal-actions"><button className="secondary" disabled={busy} onClick={() => { if (window.confirm("放弃本次表格输入与重试？已生成的提案不会删除，请先核对待确认记录。")) { setText(""); setPreview(null); setSelected([]); setRequest(null); onClose(); } }}>放弃本次输入与重试</button>{preview && <button className="secondary" disabled={busy || Boolean(request?.body)} onClick={() => { setPreview(null); setError(""); }}>返回修改表格</button>}<button className="primary" disabled={busy || (preview ? !selected.length : !text.trim())} onClick={() => run(Boolean(preview))}>{busy ? "处理中…" : preview ? `生成 ${selected.length} 行检验提案` : "预览并匹配"}</button></div>}
    </div>
  </Modal>;
}
