import test from "node:test";
import assert from "node:assert/strict";
import { parsePatientImport, parsePatientImportTable } from "../../shared/patient-import.mjs";

test("unknown header columns are skipped and reported instead of rejecting the sheet", () => {
  const { rows, ignoredColumns } = parsePatientImportTable("姓名,住址,电话,职业,\n张三,北京,13800000000,教师,\n");
  assert.deepEqual(ignoredColumns, ["住址", "职业"]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].errors, []);
  assert.equal(rows[0].input.name, "张三");
  assert.equal(rows[0].input.phone, "13800000000");
  assert.equal("住址" in rows[0].input, false);
  assert.equal(Object.keys(rows[0].input).includes("undefined"), false);
});

test("duplicate known columns are still rejected", () => {
  assert.throws(() => parsePatientImport("姓名,电话,联系电话\n张三,1,2\n"), /重复列/);
});

test("年龄 / age columns become an estimated birth year", () => {
  const rows = parsePatientImport("姓名,年龄\n张三,60\n李四,61岁\n王五,130\n赵六,abc\n钱七,0\n", { currentYear: 2026 });
  assert.equal(rows[0].input.birthYear, 1966);
  assert.equal(rows[1].input.birthYear, 1965);
  assert.match(rows[2].errors.join(), /0–120/);
  assert.match(rows[3].errors.join(), /0–120/);
  assert.equal(rows[4].input.birthYear, 2026);
  assert.equal("age" in rows[0].input, false);
  const english = parsePatientImport("name,age\nZhang,40\n", { currentYear: 2026 });
  assert.equal(english[0].input.birthYear, 1986);
});

test("an explicit birth year wins over age", () => {
  const rows = parsePatientImport("姓名,出生年份,年龄\n张三,1950,60\n", { currentYear: 2026 });
  assert.equal(rows[0].input.birthYear, 1950);
});

test("missing 姓名 column is still an error", () => {
  assert.throws(() => parsePatientImport("住址,电话\n北京,1\n"), /姓名/);
});

test("a clinic's own sheet: title row, 门诊号/出生日期 headers and clinical columns come in for review", () => {
  const { rows, ignoredColumns } = parsePatientImportTable(
    "门诊随访名单\t\t\t\t\t\t\t\n门诊号\t姓名\t出生日期\t诊断\t目前用药\t末次就诊\t备注\t科室\nMZ1\t周国强\t1948/1/1\t阵发性房颤；高血压\t利伐沙班20mg qd；缬沙坦80mg qd\t2026/9/1\t\t心内\nMZ2\t褚玉梅\t1950-03-02\t阵发性房颤\t未抗凝\t\t患者拒绝抗凝\t心内\n",
    { currentYear: 2026 });
  assert.deepEqual(ignoredColumns, ["科室"]);
  assert.deepEqual(rows.map((row) => row.errors), [[], []]);
  const [first, second] = rows.map((row) => row.input);
  assert.equal(first.patientNumber, "MZ1");
  assert.equal(first.birthYear, 1948);
  assert.deepEqual(first.diagnoses.map((d) => [d.name, d.status]), [["阵发性房颤", "confirmed"], ["高血压", "confirmed"]]);
  assert.deepEqual(first.medications.map((m) => [m.name, m.dose, m.frequency, m.status]), [["利伐沙班", "20mg", "qd", "active"], ["缬沙坦", "80mg", "qd", "active"]]);
  assert.deepEqual(first.visits.map((v) => v.date), ["2026-09-01"]);
  // “未抗凝”不是一个药；没填末次就诊就不建就诊记录。
  assert.equal(second.medications, undefined);
  assert.equal(second.visits, undefined);
  assert.equal(second.note, "患者拒绝抗凝");
});
