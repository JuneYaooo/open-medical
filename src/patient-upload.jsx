import { useEffect, useImperativeHandle, useRef, useState } from "react";
import { Loader2, Upload } from "lucide-react";
import { api, PENDING_REFRESH_EVENT } from "./agent-runtime";
import { importMaterial, uploadScannedPages, uploadProgressText, MATERIAL_ACCEPT } from "./import-material";

// 老患者补资料的一步入口：选文件 → 存进患者资料库 → 后台按资料核对档案，
// 生成待核对的档案更新（检验、用药、诊断等），医生在患者页顶部核对确认。
// 不经过任务工作区；未连接模型时只存资料，不整理。
// 等「按资料核对档案」这一轮跑完，再通知患者页刷新待核对条目。
// 返回 false 表示调用方已卸载、不再需要结果。
export async function waitForRecordCheck(sessionId, runId, alive = () => true) {
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    if (!alive()) return false;
    const session = await api(`/api/sessions/${sessionId}`);
    const run = (session.runs || []).find((r) => r.id === runId);
    if (session.running || (run && ["running", "queued"].includes(run.status))) continue;
    if (run && !["completed", "waiting"].includes(run.status)) throw new Error(run.error || "整理没有完成，资料已保存在资料库，可稍后重试。");
    window.dispatchEvent(new Event(PENDING_REFRESH_EVENT));
    return true;
  }
}

export function PatientUpload({ ref, patient, sessionId, modelConfigured, consentGranted, onChanged, onError }) {
  const input = useRef(null);
  const [phase, setPhase] = useState(null); // null | uploading | confirm | organizing | done | saved
  const [progress, setProgress] = useState(null);
  const [saved, setSaved] = useState([]);
  const [message, setMessage] = useState("");
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  useEffect(() => { setPhase(null); setSaved([]); setMessage(""); }, [patient.id]);
  useImperativeHandle(ref, () => ({ open: () => input.current?.click() }), []);
  const busy = phase === "uploading" || phase === "organizing";

  const organize = async (files) => {
    setPhase("organizing"); setMessage("");
    try {
      // 图片和扫描页先识别文字；纯文本资料原样返回。
      for (const file of files) await api(`/api/sessions/${sessionId}/files/${file.id}/prepare`, "POST", {});
      const { runId } = await api(`/api/sessions/${sessionId}/record-refresh`, "POST", { fileIds: files.map((f) => f.id), reason: "新增资料" });
      if (!await waitForRecordCheck(sessionId, runId, () => live.current)) return;
      await onChanged?.();
      if (live.current) { setPhase("done"); setMessage(""); }
    } catch (err) {
      if (!live.current) return;
      setPhase("saved");
      setMessage(err.code === "RUN_ACTIVE" ? "这位患者还有任务在运行，资料已保存，等任务结束后再点「整理入档」。" : err.message);
    }
  };

  const choose = async (event) => {
    const chosen = [...(event.target.files || [])];
    event.target.value = "";
    if (!chosen.length || busy) return;
    setPhase("uploading"); setMessage(""); onError?.("");
    const stored = [], failed = [];
    for (const [index, file] of chosen.entries()) {
      try {
        setProgress({ name: file.name, index, files: chosen.length, stage: "read" });
        const material = await importMaterial(file, (e) => setProgress({ name: file.name, index, files: chosen.length, ...e }));
        const finalized = await uploadScannedPages(sessionId, material, (done, count) => setProgress({ name: file.name, index, files: chosen.length, stage: "upload", done, count }));
        setProgress({ name: file.name, index, files: chosen.length, stage: "save" });
        stored.push(await api(`/api/sessions/${sessionId}/files`, "POST", finalized));
      } catch (err) {
        failed.push(err.code === "DUPLICATE_FILE" ? `${file.name}（资料库里已有）` : `${file.name}：${err.message}`);
      }
    }
    setProgress(null);
    if (!live.current) return;
    await onChanged?.();
    setSaved(stored);
    const failText = failed.length ? `未保存：${failed.join("；")}` : "";
    if (!stored.length) { setPhase(null); onError?.(failText || "没有保存任何资料"); return; }
    if (!modelConfigured) { setPhase("saved"); setMessage(failText); return; }
    if (!consentGranted) { setPhase("confirm"); setMessage(failText); return; }
    setMessage(failText);
    await organize(stored);
  };

  const names = saved.map((f) => f.name).join("、");
  return <>
    <input ref={input} type="file" multiple hidden accept={MATERIAL_ACCEPT} onChange={choose} />
    {phase && <div className={`notice patient-upload-status ${phase}`} role="status">
      {phase === "uploading" && <p><Loader2 size={15} className="spin" />{uploadProgressText(progress)}</p>}
      {phase === "organizing" && <p><Loader2 size={15} className="spin" />已存入资料库，正在按 {saved.length} 份新资料核对档案。有出入的条目会列在上方，点「核对」确认后才写入。</p>}
      {phase === "done" && <p>已按新资料核对完档案。有出入的条目已列在上方，点「核对」确认后写入；上方没有新条目，说明档案和资料一致。<button className="text-button" onClick={() => setPhase(null)}>知道了</button></p>}
      {phase === "confirm" && <p>已存入资料库：{names}。要用当前模型读取这些资料并更新档案吗？<button className="primary" onClick={() => organize(saved)}>整理入档</button><button className="text-button" onClick={() => setPhase(null)}>先不整理</button></p>}
      {phase === "saved" && <p>已存入资料库：{names}。{modelConfigured ? <button className="text-button" onClick={() => organize(saved)}>整理入档</button> : "连接模型后可以自动整理进档案；化验单上的数值不连模型也能读：检验结果 → 手动添加 → 多项 → 从已上传的化验单读取。"}<button className="text-button" onClick={() => setPhase(null)}>知道了</button></p>}
      {["saved", "confirm", "done"].includes(phase) && saved.some((f) => f.privacy || /\[患者姓名\]/.test(f.name || "")) && <p className="muted">已按隐私设置脱敏保存：姓名、电话等换成了占位符，原件没有保留。想保留原件，可在 设置 → 隐私保护 关闭患者资料脱敏后重新上传。</p>}
      {message && <p className="form-error">{message}</p>}
    </div>}
  </>;
}

export function PatientUploadButton({ onClick, disabled, className = "secondary", label = "添加资料" }) {
  return <button className={className} disabled={disabled} title="化验单、检查报告、病历照片或文档，存入资料库并整理进档案" onClick={onClick}><Upload size={15} /> {label}</button>;
}
