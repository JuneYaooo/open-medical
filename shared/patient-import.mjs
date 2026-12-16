import { patientPhone } from "./patient-phone.mjs";
// 表头的常见叫法。诊所自己维护的名单里，编号常叫门诊号/病历号，生日常是完整日期。
const headers = {
  姓名: "name", 患者姓名: "name", 病人姓名: "name", name: "name",
  患者编号: "patientNumber", 编号: "patientNumber", 门诊号: "patientNumber", 病历号: "patientNumber", 病案号: "patientNumber", 住院号: "patientNumber", 就诊卡号: "patientNumber", patientnumber: "patientNumber",
  性别: "gender", gender: "gender",
  出生年份: "birthYear", 出生年: "birthYear", 出生日期: "birthYear", 出生年月: "birthYear", 生日: "birthYear", birthyear: "birthYear", birthday: "birthYear",
  年龄: "age", age: "age",
  电话: "phone", 联系电话: "phone", 手机: "phone", 手机号: "phone", 联系方式: "phone", phone: "phone",
  分组: "groups", groups: "groups", 标签: "tags", tags: "tags",
  诊断: "diagnoses", 主要诊断: "diagnoses", 临床诊断: "diagnoses", 疾病诊断: "diagnoses", diagnosis: "diagnoses",
  用药: "medications", 目前用药: "medications", 当前用药: "medications", 在用药物: "medications", 现用药: "medications", medications: "medications",
  末次就诊: "lastVisit", 末次就诊日期: "lastVisit", 最近就诊: "lastVisit", 上次就诊: "lastVisit", 末次随访: "lastVisit",
  备注: "note", note: "note",
};
const DATE = /^(\d{4})\s*[-/.年]\s*(\d{1,2})(?:\s*[-/.月]\s*(\d{1,2})\s*日?)?/;
// 一个单元格里的多项：分号、顿号、换行分隔；逗号常出现在一项内部，不拆。
const splitItems = (text) => String(text || "").split(/[；;、\n]/).map((item) => item.trim()).filter(Boolean);
// “未抗凝”“无”这类写的是“没有”，不是一个药或一个诊断。
const negation = (text) => /^(无|未|暂无|否认|不详|-|—|\/)/.test(text);
// “利伐沙班20mg qd” → 药名 / 剂量 / 频次；拆不出来就整段当药名，由医生在档案里核对。
export function parseMedicationCell(text) {
  const match = text.match(/^(.*?)[\s]*(\d+(?:\.\d+)?\s*(?:mg|g|μg|ug|mcg|ml|mL|IU|iu|U|u|片|粒|支|袋|单位|丸|滴))\s*(.*)$/);
  if (!match || !match[1].trim()) return { name: text.slice(0, 120) };
  return { name: match[1].trim().slice(0, 120), dose: match[2].replace(/\s+/g, "").slice(0, 60), ...(match[3].trim() ? { frequency: match[3].trim().slice(0, 60) } : {}) };
}
export const PATIENT_IMPORT_TEMPLATE = "姓名,患者编号,性别,出生年份,电话,诊断,目前用药,末次就诊,分组,标签\n";

// Small RFC-style quoted cell parser for CSV and tab-separated Excel paste.
// Reject malformed quoting; never execute spreadsheet expressions.
// Returns only the rows; use parsePatientImportTable to also learn which
// header columns were not recognised and therefore skipped.
export function parsePatientImport(text, options) {
  return parsePatientImportTable(text, options).rows;
}

// Unknown columns (e.g. 住址、备注 exported from another system) are skipped
// instead of rejecting the whole sheet; their header names are returned so the
// preview can say 「已忽略列：…」. 年龄 is converted to an estimated birth year.
export function parsePatientImportTable(text, { currentYear = new Date().getFullYear() } = {}) {
  if (typeof text !== "string" || !text.trim() || new TextEncoder().encode(text).length > 200000) throw new Error("请提供 200KB 以内的患者表格文本");
  text = text.replace(/^\uFEFF/, "");
  const first = text.split(/\r?\n/, 1)[0], delimiter = first.includes("\t") ? "\t" : ",";
  const rows = [], lineNumbers = []; let row = [], cell = "", quoted = false, closed = false, line = 1, rowStart = 1;
  const pushCell = () => { row.push(cell); cell = ""; closed = false; };
  const pushRow = () => { pushCell(); if (row.some(value => value.trim())) { rows.push(row); lineNumbers.push(rowStart); } row = []; if (rows.length > 201) throw new Error("一次最多导入 200 位患者，请分批处理"); };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else { quoted = false; closed = true; } }
      else { cell += char; if (char === "\n" || char === "\r" && text[i + 1] !== "\n") line++; }
    } else if (char === delimiter) pushCell();
    else if (char === "\n" || char === "\r") { if (char === "\r" && text[i + 1] === "\n") i++; pushRow(); line++; rowStart = line; }
    else if (char === '"' && !cell && !closed) quoted = true;
    else { if (closed && char.trim() || char === '"') throw new Error("表格引号格式不正确，请使用 CSV 模板或直接粘贴 Excel 单元格"); cell += char; }
  }
  if (quoted) throw new Error("表格中有未闭合的引号");
  if (cell || row.length) pushRow();
  // 表头不一定在第一行：Excel 名单顶上常有一行标题。取前几行里第一个含「姓名」列的行。
  const column = (name) => Object.hasOwn(headers, name.trim().toLowerCase()) ? headers[name.trim().toLowerCase()] : undefined;
  const headerIndex = rows.slice(0, 5).findIndex((cells) => cells.some((name) => column(name) === "name"));
  if (headerIndex > 0) { rows.splice(0, headerIndex); lineNumbers.splice(0, headerIndex); }
  const headerCells = rows.shift() || [];
  const columns = headerCells.map(column);
  if (!columns.includes("name")) throw new Error("表头必须包含「姓名」列，请下载模板核对表头");
  const known = columns.filter(Boolean);
  if (new Set(known).size !== known.length) throw new Error("表头有重复列（例如同时有「电话」和「联系电话」），请只保留一列");
  const ignoredColumns = headerCells.filter((name, i) => !columns[i] && name.trim()).map((name) => name.trim());
  lineNumbers.shift();
  if (!rows.length) throw new Error("表格中没有患者记录");
  const parsed = rows.map((cells, index) => {
    const input = Object.fromEntries(columns.flatMap((key, i) => key ? [[key, key === "phone" ? cells[i] || "" : (cells[i] || "").trim()]] : []));
    const errors = [];
    // 行尾多出的空单元格（Excel 常见）不算列数不一致。
    while (cells.length > columns.length && !cells.at(-1).trim()) cells.pop();
    if (cells.length > columns.length) errors.push("列数与表头不一致");
    if (!input.name?.trim() || input.name.length > 80) errors.push("姓名须为 1–80 字");
    if ((input.patientNumber || "").length > 40) errors.push("编号过长");
    if (input.gender) { const choices = { 男: "male", 女: "female", 未知: "unknown", male: "male", female: "female", unknown: "unknown" }; const value = Object.hasOwn(choices, input.gender.toLowerCase()) ? choices[input.gender.toLowerCase()] : undefined; if (!value) errors.push("性别请填写男、女或未知"); input.gender = value; } else delete input.gender;
    // 出生日期只取年份（档案目前只记出生年）。
    if (input.birthYear && DATE.test(input.birthYear)) input.birthYear = input.birthYear.match(DATE)[1];
    if (input.birthYear) { if (!/^\d{4}$/.test(input.birthYear) || +input.birthYear < 1900 || +input.birthYear > currentYear) errors.push("出生年份无效"); input.birthYear = Number(input.birthYear); }
    else if (input.age) { const age = input.age.replace(/岁$/, "").trim(); if (!/^\d{1,3}$/.test(age) || +age > 120) errors.push("年龄请填写 0–120 的整数"); else input.birthYear = currentYear - Number(age); }
    if (!input.birthYear) delete input.birthYear;
    delete input.age;
    for (const [key, max] of [["groups", 10], ["tags", 20]]) {
      input[key] = [...new Set((input[key] || "").split(/[，,;；]/).map((s) => s.trim()).filter(Boolean))];
      if (input[key].length > max || input[key].some((value) => value.length > 40)) errors.push(`${key === "groups" ? "分组" : "标签"}数量或长度超限`);
    }
    // 临床列：这是医生自己维护的名单，预览核对后按原样进档案，来源记为“表格导入”。
    if (columns.includes("diagnoses")) {
      const names = splitItems(input.diagnoses).filter((name) => !negation(name));
      if (names.length > 40 || names.some((name) => name.length > 120)) errors.push("诊断数量或长度超限");
      input.diagnoses = names.map((name) => ({ name, status: "confirmed", source: "表格导入" }));
      if (!input.diagnoses.length) delete input.diagnoses;
    }
    if (columns.includes("medications")) {
      const items = splitItems(input.medications).filter((item) => !negation(item));
      if (items.length > 60) errors.push("用药数量超限");
      input.medications = items.map((item) => ({ ...parseMedicationCell(item), status: "active", source: "表格导入" }));
      if (!input.medications.length) delete input.medications;
    }
    if (columns.includes("lastVisit")) {
      const match = (input.lastVisit || "").match(DATE);
      if (input.lastVisit && !(match && match[3])) errors.push("末次就诊请填写完整日期，如 2026-11-05");
      else if (match) {
        const date = `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
        if (Number.isNaN(Date.parse(date)) || date > new Date().toISOString().slice(0, 10)) errors.push("末次就诊日期无效");
        else input.visits = [{ date, reason: "末次就诊（表格导入）", source: "表格导入" }];
      }
      delete input.lastVisit;
    }
    if (columns.includes("note")) { if ((input.note || "").length > 2000) errors.push("备注过长"); if (!input.note) delete input.note; }
    const phone = patientPhone(input.phone);
    if (phone.error) errors.push(phone.error);
    else if (phone.value) input.phone = phone.value;
    else delete input.phone;
    return { row: lineNumbers[index], input, errors };
  });
  return { rows: parsed, ignoredColumns };
}
