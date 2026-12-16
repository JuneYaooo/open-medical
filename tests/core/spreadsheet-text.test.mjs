import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { spreadsheetText } from "../../server/medical/spreadsheet-text.mjs";
import { parsePatientImportTable } from "../../shared/patient-import.mjs";

test("Excel 名单转成表格文本后可直接预览：日期写成 YYYY-MM-DD，单元格内换行当作分隔多项", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("门诊患者");
  sheet.addRow(["门诊随访名单"]);
  sheet.addRow(["门诊号", "姓名", "出生日期", "诊断", "末次就诊"]);
  sheet.addRow(["MZ1", "周国强", new Date(Date.UTC(1948, 0, 1)), "阵发性房颤\n高血压", new Date(Date.UTC(2026, 8, 1))]);
  const { text, rows, sheet: name } = await spreadsheetText(Buffer.from(await workbook.xlsx.writeBuffer()));
  assert.equal(name, "门诊患者");
  assert.equal(rows, 3);
  assert.equal(text.split("\n")[2], "MZ1\t周国强\t1948-01-01\t阵发性房颤；高血压\t2026-09-01");
  const [row] = parsePatientImportTable(text, { currentYear: 2026 }).rows;
  assert.deepEqual(row.errors, []);
  assert.equal(row.input.birthYear, 1948);
  assert.deepEqual(row.input.diagnoses.map((d) => d.name), ["阵发性房颤", "高血压"]);
  assert.equal(row.input.visits[0].date, "2026-09-01");
});

test("不是 Excel 的内容给出能看懂的提示", async () => {
  await assert.rejects(() => spreadsheetText(Buffer.from("姓名,电话\n张三,1\n")), /读不出这个 Excel 文件/);
});
