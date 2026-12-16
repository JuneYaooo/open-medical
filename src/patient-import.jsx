import { useRef, useState } from "react";
import { Upload, Download } from "lucide-react";
import { PATIENT_IMPORT_TEMPLATE } from "../shared/patient-import.mjs";
import { api } from "./agent-runtime";
import { Modal } from "./components";

// Excel 在中文 Windows 上「另存为 CSV」默认是 GB18030（GBK），不是 UTF-8。
// 先按严格 UTF-8 解码，失败再按 GB18030；去掉 BOM。
export function decodeTableFile(buffer) {
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(buffer); }
  catch { text = new TextDecoder("gb18030").decode(buffer); }
  return text.replace(/^\uFEFF/, "");
}

// 选中的表格文件 → 表格文本。Excel 工作簿交给本机服务读第一张工作表，
// CSV/TSV 在浏览器里解码。
export async function readTableFile(file) {
  if (/\.xlsx$/i.test(file.name)) {
    if (file.size > 5 * 1024 * 1024) throw new Error("Excel 文件超过 5MB，请拆分后导入");
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return (await api("/api/import/spreadsheet-text", "POST", { base64: btoa(binary) })).text;
  }
  if (/\.xls$/i.test(file.name)) throw new Error("旧版 .xls 文件读不了，请在 Excel 里另存为 .xlsx 后再选");
  if (file.size > 200000) throw new Error("表格超过 200KB，请分批导入");
  return decodeTableFile(await file.arrayBuffer());
}

// 把已归档患者恢复到在管列表：先读最新 revision，再带 expectedRevision 保存。
export async function restoreArchivedPatient(id) {
  const current = await api(`/api/patients/${id}`);
  if (!current.archived) return current;
  return api(`/api/patients/${id}`, "PATCH", { expectedRevision: current.revision, archived: false });
}

export function PatientImportModal({ onClose, onImported, onOpenPatient }) {
  const [text, setText] = useState(""), [preview, setPreview] = useState(null), [selected, setSelected] = useState([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [restoreFailed, setRestoreFailed] = useState(null);
  const requestId = useRef(crypto.randomUUID()), inFlight = useRef(false), fileInput = useRef(null);
  const loadFile = async (file) => {
    if (!file) return;
    try {
      setText(await readTableFile(file)); setPreview(null); setError("");
    } catch (err) { setError(err.message); }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob(["\uFEFF" + PATIENT_IMPORT_TEMPLATE], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a"); a.href = url; a.download = "患者导入模板.csv"; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const openAndRestore = async (id) => {
    if (inFlight.current) return; inFlight.current = true; setBusy(true); setError(""); setRestoreFailed(null);
    try { await restoreArchivedPatient(id); onOpenPatient(id); }
    catch (err) { setError(`恢复档案未成功：${err.message}`); setRestoreFailed(id); }
    finally { inFlight.current = false; setBusy(false); }
  };
  const run = async (commit) => {
    if (inFlight.current) return; inFlight.current = true; setBusy(true); setError("");
    try {
      if (commit) {
        const result = await api("/api/patients/import/commit", "POST", { text, fingerprint: preview.fingerprint, requestId: requestId.current, selectedRows: selected,
          distinctRows: preview.rows.filter((row) => row.status === "same_name" && selected.includes(row.row)).map((row) => row.row) });
        await onImported(result);
      } else {
        const result = await api("/api/patients/import/preview", "POST", { text });
        setPreview(result); setSelected(result.rows.filter((row) => row.status === "ready").map((row) => row.row)); requestId.current = crypto.randomUUID();
      }
    } catch (err) { setError(err.message); }
    finally { inFlight.current = false; setBusy(false); }
  };
  return <Modal title="导入已有患者" wide onClose={() => { if (!busy) onClose(); }}>
    <div className="patient-import"><p className="muted">支持 Excel（.xlsx）、CSV 文件，或从 Excel 复制表格粘贴。先预览、核对身份，再新建档案；每次最多 200 位。</p>
      {!preview ? <><div className="toolbar-actions"><button className="secondary" disabled={busy} onClick={download}><Download size={14} /> 下载空白模板</button><button className="secondary" disabled={busy} onClick={() => fileInput.current.click()}><Upload size={14} /> 选择表格文件</button><input ref={fileInput} type="file" accept=".xlsx,.xls,.csv,.tsv,.txt" hidden onChange={(e) => { loadFile(e.target.files?.[0]); e.target.value = ""; }} /></div>
        <label>患者表格文本<textarea rows={10} maxLength={200000} disabled={busy} value={text} onChange={(e) => setText(e.target.value)} placeholder={`${PATIENT_IMPORT_TEMPLATE}可直接粘贴包含表头的 Excel 单元格`} /></label>
        <small className="muted">可识别的列：姓名、患者编号（门诊号/病历号）、性别、出生日期或年份（或年龄）、电话、诊断、目前用药、末次就诊、备注、分组、标签；其他列会被忽略。诊断和用药一格多项时用分号或顿号隔开，来源记为“表格导入”。检验结果请用「导入检验结果」。</small></> : <>
        <div className="import-summary"><b>{preview.rows.length} 条记录</b><span>{preview.counts.ready} 条可新建</span><span>{preview.counts.same_name} 条同名待核对</span><span>{preview.counts.existing} 条编号已存在</span><span>{preview.counts.invalid} 条需修正</span></div>
        {preview.ignoredColumns?.length > 0 && <p className="muted">已忽略列：{preview.ignoredColumns.join("、")}（不在导入范围内，未读取）</p>}
        <p className="muted">相同编号不会覆盖已有档案；同名行需要逐条确认。错误行可返回修改，也可仅导入已选行。</p>
        <div className="import-table"><table><thead><tr><th>选择</th><th>行</th><th>姓名 / 编号</th><th>基础信息</th><th>诊断 / 用药 / 末次就诊</th><th>核对结果</th></tr></thead><tbody>{preview.rows.map((row) => <tr key={row.row}><td><input type="checkbox" aria-label={`选择第 ${row.row} 行${row.status === "same_name" ? "，已核对是另一位同名患者" : ""}`} disabled={busy || ["existing", "invalid"].includes(row.status)} checked={selected.includes(row.row)} onChange={(e) => setSelected((prev) => e.target.checked ? [...prev, row.row] : prev.filter((number) => number !== row.row))} /></td><td>{row.row}</td><td><b>{row.input.name || "缺少姓名"}</b><small>{row.input.patientNumber || "未填编号"}</small></td><td>{row.input.birthYear ? `${row.input.birthYear} 年生` : "出生年未填"}<small>{[{ male: "男", female: "女" }[row.input.gender], row.input.phone || "电话未填"].filter(Boolean).join(" · ")}</small></td><td>{(row.input.diagnoses || []).map((d) => d.name).join("；") || "—"}<small>{(row.input.medications || []).map((m) => [m.name, m.dose, m.frequency].filter(Boolean).join(" ")).join("；")}</small>{row.input.visits?.[0] && <small>末次就诊 {row.input.visits[0].date}</small>}</td><td>{row.status === "ready" ? "可新建" : row.status === "existing" ? <><span>编号已存在{row.existing.archived ? "（已归档）" : ""}</span><button className="text-button" disabled={busy} onClick={() => onOpenPatient(row.existing.id)}>打开已有档案</button></> : row.status === "invalid" ? row.errors.join("；") : <><b>勾选表示：已核对是另一位患者</b><small>{row.matches.map((p) => `${p.name} · ${p.patientNumber || p.id.slice(0, 8)} · ${p.birthYear || "出生年未填"}${p.archived ? " · 已归档" : ""}`).join("；")}{row.sameBatchName ? `；表内另有 ${row.sameBatchName} 条同名记录` : ""}</small>{row.matches.map((p) => <button key={p.id} className="text-button" disabled={busy} onClick={() => p.archived ? openAndRestore(p.id) : onOpenPatient(p.id)}>{p.archived ? "打开并恢复档案" : "打开已有档案"} · {p.patientNumber || p.name}</button>)}</>}</td></tr>)}</tbody></table></div>
      </>}
      {error && <p className="error-text" role="alert">{error}{restoreFailed && <> <button className="text-button" disabled={busy} onClick={() => { const id = restoreFailed; setRestoreFailed(null); onOpenPatient(id); }}>仍然打开档案</button></>}</p>}
      <div className="modal-actions">{preview && <button className="secondary" disabled={busy} onClick={() => { setPreview(null); setError(""); }}>返回修改表格</button>}<button className="primary" disabled={busy || (preview ? !selected.length : !text.trim())} onClick={() => run(Boolean(preview))}>{busy ? "处理中…" : preview ? `新建 ${selected.length} 位患者` : "预览并检查"}</button></div>
    </div>
  </Modal>;
}
