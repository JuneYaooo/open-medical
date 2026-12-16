import { genericLabEntry } from "./lab-flags.mjs";
import { normalizeCjkRadicals } from "./pdf-text.mjs";
// 从化验单的文字（PDF 文字层或 OCR 结果）里读出“项目 数值 单位 参考范围”。
// 只做版面上的拆分，不判断临床意义；结果交给医生对照原件核对后才保存。
//
// 一行算一条的条件：先有项目名，后面跟一个单独的数字。年龄“63岁”、日期、
// 编号这类和文字连在一起的数字不算数值，所以表头和患者信息行不会被读成结果。

const NUMBER = /^[<>≤≥]?\d+(?:\.\d+)?$/;
const RANGE = /^(?:[<>≤≥]\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*[-–—~～]\s*\d+(?:\.\d+)?)$/;
const FLAG = /^[↑↓HLhl*＊]+$|^(?:偏?高|偏?低|阳性|阴性|正常)$/;
const CJK = /[一-鿿]/;
// 行内出现这些词说明是表头或说明文字。
const HEADER = /项目|结果|单位|参考|提示|姓名|性别|年龄|标本|日期|医师|检验者|审核|科室|床号|报告/;
const DATE = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/;

// PDF 文字层常把一个中文词拆开（“糖化 血 红蛋 白”）；汉字之间的空格去掉，
// 汉字和英文缩写之间留一个空格（“糖化血红蛋白 HbA1c”）。
const joinName = (tokens) => tokens.reduce((name, token) =>
  !name ? token : CJK.test(name.at(-1)) && CJK.test(token[0]) ? name + token : `${name} ${token}`, "");

export function parseLabReportText(text) {
  const rows = [], seen = new Set();
  // 早先存进来的 PDF 文字里可能有部首字符（“⾎”），先换回常用字。
  text = normalizeCjkRadicals(text);
  for (const raw of text.split(/\r?\n/)) {
    // 方括号开头的是页码、图片等版面标记，不是结果行。
    if (/^\s*[[【]/.test(raw)) continue;
    const tokens = raw.replace(/[|｜\t]/g, " ").trim().split(/\s+/).filter(Boolean);
    const at = tokens.findIndex((token, index) => index > 0 && NUMBER.test(token));
    if (at < 1) continue;
    const nameTokens = tokens.slice(0, at);
    // 项目名里至少要有文字；纯数字、纯符号开头的行不是结果行。
    if (!nameTokens.some((token) => /[A-Za-z一-鿿]/.test(token)) || nameTokens.some((token) => HEADER.test(token) || /[:：]/.test(token))) continue;
    const item = joinName(nameTokens).slice(0, 80);
    const value = tokens[at].replace(/^[<>≤≥]/, "");
    let unit = "", referenceRange = "";
    const rest = tokens.slice(at + 1);
    // “3.9 - 6.1” 这样被空格拆开的范围先并回去。
    for (let i = 0; i < rest.length - 2; i++)
      if (NUMBER.test(rest[i]) && /^[-–—~～]$/.test(rest[i + 1]) && NUMBER.test(rest[i + 2])) rest.splice(i, 3, `${rest[i]}-${rest[i + 2]}`);
    for (const token of rest) {
      if (FLAG.test(token)) continue;
      if (!referenceRange && RANGE.test(token)) referenceRange = token.replace(/\s+/g, "");
      else if (!unit && !referenceRange && !NUMBER.test(token) && token.length <= 20) unit = token;
    }
    const key = `${item}|${unit}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ item, value, unit, referenceRange });
    if (rows.length >= 60) break;
  }
  const date = String(text || "").match(DATE);
  const iso = date ? `${date[1]}-${date[2].padStart(2, "0")}-${date[3].padStart(2, "0")}` : "";
  return { rows, date: iso && !Number.isNaN(Date.parse(iso)) ? iso : "" };
}

// 化验单上常印“中文名 缩写”（空腹血糖 GLU）。整名对不上内置项目时，逐段再认一次。
function knownEntry(item) {
  return genericLabEntry(item) || String(item || "").split(/\s+/).map((part) => genericLabEntry(part)).find(Boolean) || null;
}

// 患者档案里已经有同一个项目（叫法可能不同，如 HbA1c / 糖化血红蛋白）时，沿用档案里的
// 叫法，趋势才会接在同一条线上；档案里没有的项目保持化验单上的原名。
export function alignLabItems(rows, existingLabs = []) {
  const existing = new Map();
  for (const lab of existingLabs) {
    const entry = knownEntry(lab?.item);
    if (entry && !existing.has(entry)) existing.set(entry, lab.item);
  }
  const names = new Set(existingLabs.map((lab) => lab?.item));
  return rows.map((row) => {
    if (names.has(row.item)) return row;
    const entry = knownEntry(row.item);
    return entry && existing.has(entry) ? { ...row, item: existing.get(entry) } : row;
  });
}
