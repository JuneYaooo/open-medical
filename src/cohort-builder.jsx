import { useState } from "react";
import { Plus, Search, X } from "lucide-react";
import { CohortCard } from "./cohort-card.jsx";

// 不连模型也能按条件找患者：医生在这里直接选条件，由本机的确定性查询
// （与助手使用的 cohort_query 同一套判断）给出名单和依据。
const FIELDS = [
  ["diagnosis", "诊断"],
  ["medication", "在用药物"],
  ["lab", "检验结果"],
  ["visit", "久未就诊"],
  ["age", "年龄"],
  ["sex", "性别"],
  ["group", "分组"],
];
const OPS = [["gt", ">"], ["gte", "≥"], ["lt", "<"], ["lte", "≤"]];
const blank = (field = "diagnosis") => ({ field, kind: "include", text: "", op: "gt", value: "", days: "90", min: "", max: "", sex: "female" });
const terms = (text) => text.split(/[,，、;；\n]/).map((item) => item.trim()).filter(Boolean);

// 把一行表单变成查询条件；填得不完整时返回原因。
export function conditionFromRow(row) {
  const kind = row.kind === "exclude" ? "exclude" : "include";
  if (row.field === "lab") {
    const items = terms(row.text), value = Number(row.value);
    if (!items.length) return { error: "请填写检验项目" };
    if (row.value === "" || !Number.isFinite(value)) return { error: "请填写比较的数值" };
    return { condition: { label: `${items[0]} ${OPS.find(([id]) => id === row.op)?.[1] || ">"} ${value}`, kind, field: "lab", items, op: row.op, value } };
  }
  if (row.field === "visit") {
    const days = Number(row.days);
    if (!Number.isInteger(days) || days < 1) return { error: "请填写天数" };
    return { condition: { label: `末次就诊距今超过 ${days} 天`, kind, field: "visit", olderThanDays: days } };
  }
  if (row.field === "age") {
    const min = row.min === "" ? undefined : Number(row.min), max = row.max === "" ? undefined : Number(row.max);
    if (min === undefined && max === undefined) return { error: "请填写年龄范围" };
    return { condition: { label: `年龄 ${min ?? ""}–${max ?? ""} 岁`, kind, field: "age", ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) } };
  }
  if (row.field === "sex") return { condition: { label: row.sex === "male" ? "男性" : "女性", kind, field: "sex", sex: row.sex } };
  const list = terms(row.text);
  if (!list.length) return { error: `请填写${FIELDS.find(([id]) => id === row.field)?.[1] || "名称"}` };
  return { condition: { label: `${kind === "exclude" ? "没有" : ""}${FIELDS.find(([id]) => id === row.field)?.[1]}：${list.join(" / ")}`, kind, field: row.field, terms: list.slice(0, 12) } };
}

const PRESETS = [
  ["糖化血红蛋白 > 7", [{ ...blank("lab"), text: "糖化血红蛋白", op: "gt", value: "7" }]],
  ["超过 90 天没来", [{ ...blank("visit"), days: "90" }]],
  ["房颤但没在用抗凝药", [{ ...blank("diagnosis"), text: "房颤、心房颤动" }, { ...blank("medication"), kind: "exclude", text: "华法林、利伐沙班、达比加群、艾多沙班、阿哌沙班" }]],
];

export function CohortBuilder({ suggestions = {} }) {
  const [rows, setRows] = useState([blank()]);
  const [spec, setSpec] = useState(null);
  const [error, setError] = useState("");
  const update = (index, patch) => { setRows(rows.map((row, i) => (i === index ? { ...row, ...patch } : row))); setError(""); };
  const run = (list = rows) => {
    const conditions = [];
    for (const [index, row] of list.entries()) {
      const { condition, error: problem } = conditionFromRow(row);
      if (problem) { setError(`第 ${index + 1} 条：${problem}`); return; }
      conditions.push(condition);
    }
    setError("");
    setSpec({ title: conditions.map((c) => c.label).join("，").slice(0, 110), conditions });
  };
  const listId = (field) => `cohort-builder-${field}`;
  return <div className="cohort-builder" aria-label="按条件找患者">
    <p className="om-meta">在本机按条件筛选，不需要连接模型。多条条件要同时满足；缺资料的患者列为“待核对”。</p>
    <div className="cohort-builder-presets" role="group" aria-label="常用条件">
      <span>常用</span>
      {PRESETS.map(([label, preset]) => <button type="button" key={label} onClick={() => { setRows(preset); run(preset); }}>{label}</button>)}
    </div>
    <form onSubmit={(event) => { event.preventDefault(); run(); }}>
      {rows.map((row, index) => <div className="cohort-builder-row" key={index}>
        <select aria-label={`第 ${index + 1} 条条件类型`} value={row.field} onChange={(e) => update(index, { field: e.target.value, text: "" })}>
          {FIELDS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        {["diagnosis", "medication", "group"].includes(row.field) && <>
          <select aria-label="有或没有" value={row.kind} onChange={(e) => update(index, { kind: e.target.value })}><option value="include">有</option><option value="exclude">没有</option></select>
          <input aria-label="名称" list={listId(row.field)} value={row.text} onChange={(e) => update(index, { text: e.target.value })}
            placeholder={row.field === "diagnosis" ? "如：房颤（多个写法用顿号隔开，任一即可）" : row.field === "medication" ? "如：利伐沙班、达比加群（任一即可）" : "分组名"} />
        </>}
        {row.field === "lab" && <>
          <input aria-label="检验项目" list={listId("lab")} value={row.text} onChange={(e) => update(index, { text: e.target.value })} placeholder="如：糖化血红蛋白" />
          <select aria-label="比较" value={row.op} onChange={(e) => update(index, { op: e.target.value })}>{OPS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>
          <input aria-label="数值" type="number" step="any" value={row.value} onChange={(e) => update(index, { value: e.target.value })} placeholder="数值" />
          <small>看最近一次结果</small>
        </>}
        {row.field === "visit" && <><span>末次就诊距今超过</span><input aria-label="天数" type="number" min="1" value={row.days} onChange={(e) => update(index, { days: e.target.value })} /><span>天</span></>}
        {row.field === "age" && <><input aria-label="最小年龄" type="number" min="0" value={row.min} onChange={(e) => update(index, { min: e.target.value })} placeholder="最小" /><span>到</span><input aria-label="最大年龄" type="number" min="0" value={row.max} onChange={(e) => update(index, { max: e.target.value })} placeholder="最大" /><span>岁</span></>}
        {row.field === "sex" && <select aria-label="性别" value={row.sex} onChange={(e) => update(index, { sex: e.target.value })}><option value="female">女</option><option value="male">男</option></select>}
        {rows.length > 1 && <button type="button" className="icon-button" aria-label={`删除第 ${index + 1} 条条件`} onClick={() => setRows(rows.filter((_, i) => i !== index))}><X size={15} /></button>}
      </div>)}
      {["diagnosis", "medication", "lab", "group"].map((field) => <datalist key={field} id={listId(field)}>{(suggestions[field] || []).map((name) => <option key={name} value={name} />)}</datalist>)}
      <div className="cohort-builder-actions">
        <button type="button" className="text-button" disabled={rows.length >= 8} onClick={() => setRows([...rows, blank()])}><Plus size={14} />再加一条条件</button>
        <button type="submit" className="primary"><Search size={14} />查找患者</button>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
    </form>
    {spec && <CohortCard artifact={{ spec }} manual />}
  </div>;
}
