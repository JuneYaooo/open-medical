import test from "node:test";
import assert from "node:assert/strict";
import { alignLabItems, parseLabReportText } from "../../shared/lab-report-text.mjs";

test("化验单文字：读出项目、数值、单位和参考范围，表头和患者信息行不算", () => {
  const text = [
    "越城区人民医院 检验报告单",
    "姓名：[患者姓名] 性别：女 年龄：63岁 标本：静脉血 采样日期：2026-12-12",
    "项目 结果 单位 参考范围 提示",
    "空腹血糖 GLU 8.6 mmol/L 3.9-6.1 ↑",
    "糖化 血 红蛋 白 HbA1c 7.9 % 4.0-6.0 ↑",
    "总胆固醇 TC 5.82 mmol/L <5.18 ↑",
    "肌酐 Cr 78 μmol/L 41 - 81",
    "谷丙转氨酶 ALT 31 U/L 7-40",
    "报告日期：2026-12-12 检验者：周敏 审核者：何立",
  ].join("\n");
  const { rows, date } = parseLabReportText(text);
  assert.equal(date, "2026-12-12");
  assert.deepEqual(rows, [
    { item: "空腹血糖 GLU", value: "8.6", unit: "mmol/L", referenceRange: "3.9-6.1" },
    { item: "糖化血红蛋白 HbA1c", value: "7.9", unit: "%", referenceRange: "4.0-6.0" },
    { item: "总胆固醇 TC", value: "5.82", unit: "mmol/L", referenceRange: "<5.18" },
    { item: "肌酐 Cr", value: "78", unit: "μmol/L", referenceRange: "41-81" },
    { item: "谷丙转氨酶 ALT", value: "31", unit: "U/L", referenceRange: "7-40" },
  ]);
});

test("化验单文字：没有数值的叙述性报告读不出条目", () => {
  const { rows } = parseLabReportText("检查项目：免散瞳眼底照相（双眼）\n所见：右眼后极部散在微血管瘤，C/D约0.3。\n建议：控制血糖血压，6个月复查眼底。");
  assert.deepEqual(rows, []);
});

test("化验单文字：项目名带数字、没有单位或范围也能读", () => {
  const { rows } = parseLabReportText("CA19-9 12.4 U/mL <37\n尿比重 1.015\n25羟维生素D 18.2 ng/mL 20-100 ↓");
  assert.deepEqual(rows.map((row) => [row.item, row.value, row.unit, row.referenceRange]), [
    ["CA19-9", "12.4", "U/mL", "<37"], ["尿比重", "1.015", "", ""], ["25羟维生素D", "18.2", "ng/mL", "20-100"],
  ]);
});

test("化验单文字：部首字符换回常用字，页码标记不算结果行", () => {
  const { rows } = parseLabReportText("[PDF 第 1 页]\n空腹 ⾎ 糖 GLU 8.6 mmol/L 3.9-6.1 ↑\n糖化 ⾎ 红蛋 ⽩ HbA1c 7.9 % 4.0-6.0 ↑");
  assert.deepEqual(rows.map((row) => row.item), ["空腹血糖 GLU", "糖化血红蛋白 HbA1c"]);
});

test("化验单文字：档案里已有同一项目时沿用档案里的叫法，别的项目保持原名", () => {
  const rows = [{ item: "糖化血红蛋白 HbA1c", value: "7.9" }, { item: "空腹血糖 GLU", value: "8.6" }, { item: "尿酸 UA", value: "402" }, { item: "餐后2小时血糖", value: "11" }];
  const aligned = alignLabItems(rows, [{ item: "HbA1c" }, { item: "空腹血糖" }, { item: "血糖" }]);
  assert.deepEqual(aligned.map((row) => row.item), ["HbA1c", "空腹血糖", "尿酸 UA", "餐后2小时血糖"]);
});
