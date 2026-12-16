import test from "node:test";
import assert from "node:assert/strict";
import { extractPdfText, normalizeCjkRadicals } from "../../shared/pdf-text.mjs";

const pdf = (items) => () => ({ promise: Promise.resolve({ numPages: 1, getPage: async () => ({ getTextContent: async () => ({ items }), cleanup() {} }) }), destroy: async () => {} });
const bytes = new TextEncoder().encode("%PDF-1.7 test");
const at = (str, x, width, hasEOL = false) => ({ str, transform: [1, 0, 0, 1, x, 700], width, height: 10, hasEOL });

test("PDF 文字：被字体切开的词不加空格，表格的列之间保留空格，部首字符换回常用字", async () => {
  const { text } = await extractPdfText(bytes, pdf([
    at("糖化", 40, 20), at("⾎", 60, 10), at("红蛋", 70, 20), at("⽩", 90, 10), at("HbA1c", 104, 30), at("7.9", 200, 15), at("%", 280, 6, true),
    at("所", 40, 10), at("⻅", 50, 10), at("：未", 60, 20), at("⻅", 80, 10), at("渗出", 90, 20, true),
  ]));
  assert.equal(text, "[PDF 第 1 页]\n糖化血红蛋白 HbA1c 7.9 %\n所见：未见渗出");
});

test("PDF 文字：没有位置信息时仍按空格连接", async () => {
  const { text } = await extractPdfText(bytes, pdf([{ str: "肌酐", hasEOL: false }, { str: "78", hasEOL: true }]));
  assert.equal(text, "[PDF 第 1 页]\n肌酐 78");
});

test("部首字符：没有明确对应字的保持原样", () => {
  assert.equal(normalizeCjkRadicals("⾎糖 ⻩疸 ⺮"), "血糖 黄疸 ⺮");
});
