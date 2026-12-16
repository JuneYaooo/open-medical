import { check } from "../errors.mjs";

// Excel 工作簿 → 制表符分隔文本，供患者名单和检验结果导入的预览使用。
// 只读第一张有内容的工作表；日期写成 YYYY-MM-DD；公式取缓存值，不重新计算。
const pad = (n) => String(n).padStart(2, "0");
function cellText(cell) {
  let v = cell.value;
  if (v && typeof v === "object" && !(v instanceof Date)) {
    if ("result" in v) v = v.result;
    else if (Array.isArray(v.richText)) v = v.richText.map((part) => part.text).join("");
    else if ("text" in v) v = v.text;
    else if ("formula" in v || "sharedFormula" in v) v = "";
  }
  // exceljs 把日期读成 UTC 零点。
  if (v instanceof Date) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  // 单元格里的换行通常是在分隔多项（多个诊断、多个药），换成分号保留这层意思。
  return String(v ?? "").trim().replace(/\t+/g, " ").replace(/\s*[\r\n]+\s*/g, "；");
}

export async function spreadsheetText(bytes) {
  check(bytes?.length > 0 && bytes.length <= 5 * 1024 * 1024, "INVALID_IMPORT", "请选择 5MB 以内的 Excel 文件");
  const { default: ExcelJS } = await import("exceljs");
  const workbook = new ExcelJS.Workbook();
  try { await workbook.xlsx.load(bytes); }
  catch { check(false, "INVALID_IMPORT", "读不出这个 Excel 文件。请确认是 .xlsx 格式（旧版 .xls 请先另存为 .xlsx 或 CSV）"); }
  for (const sheet of workbook.worksheets) {
    const lines = [];
    sheet.eachRow({ includeEmpty: false }, (row) => {
      const cells = [];
      for (let col = 1; col <= sheet.columnCount; col++) cells.push(cellText(row.getCell(col)));
      if (cells.some(Boolean)) lines.push(cells.join("\t"));
    });
    if (lines.length) return { sheet: sheet.name, sheets: workbook.worksheets.length, rows: lines.length, text: lines.join("\n") + "\n" };
  }
  check(false, "INVALID_IMPORT", "这个 Excel 文件里没有内容");
}
