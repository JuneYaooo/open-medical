// PDF text extraction only: does not OCR, execute document scripts, or infer table structure.
// PDF.js is injected so the same extraction contract is tested without browser globals.
// 有些 PDF 字体把常用字存成形状相同的部首字符（“⾎”U+2F8E 而不是“血”），
// 看起来一样，却搜不到、对不上项目名。只把部首区的字符换回常用字，其余原样保留。
// 康熙部首区（U+2F00 起）有标准的兼容映射；部首补充区（U+2E80 起）没有，
// 这里只列含义明确、与常用字一一对应的那些，其余保持原样。
const RADICAL_SUPPLEMENT = { "⺟": "母", "⺠": "民", "⻁": "虎", "⻄": "西", "⻅": "见", "⻆": "角", "⻉": "贝", "⻋": "车", "⻓": "长", "⻔": "门", "⻗": "雨", "⻘": "青", "⻙": "韦", "⻚": "页", "⻛": "风", "⻜": "飞", "⻝": "食", "⻢": "马", "⻣": "骨", "⻤": "鬼", "⻥": "鱼", "⻦": "鸟", "⻧": "卤", "⻨": "麦", "⻩": "黄", "⻬": "齐", "⻮": "齿", "⻰": "龙", "⻳": "龟" };
export const normalizeCjkRadicals = (text) => String(text ?? "").replace(/[\u2E80-\u2FDF]/g, (char) => RADICAL_SUPPLEMENT[char] || char.normalize("NFKC"));

export async function extractPdfText(
  bytes,
  getDocument,
  {
    timeoutMs = 60000,
    maxPages = 300,
    maxChars = 400000,
    maxBytes = 20 * 1024 * 1024,
    allowEmpty = false,
    pdfOptions = {},
  } = {},
) {
  if (bytes.byteLength > maxBytes)
    throw new Error(
      `PDF 超过 ${Math.max(1, Math.round(maxBytes / 1024 / 1024))}MB，请拆分后导入`,
    );
  if (new TextDecoder().decode(bytes.slice(0, 5)) !== "%PDF-")
    throw new Error("文件不是有效 PDF");
  const task = getDocument({
    ...pdfOptions,
    data: bytes,
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: true,
  });
  let timer;
  const extract = async () => {
    const pdf = await task.promise;
    if (pdf.numPages > maxPages)
      throw new Error(`PDF 超过 ${maxPages} 页，请拆分后导入`);
    const pages = [];
    let chars = 0;
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      let value = "", previous = null;
      for (const item of content.items) {
        if (typeof item.str !== "string") continue;
        // 同一行里紧挨着的两段文字是一个词被字体切开了（“糖化”“血”“红蛋白”），
        // 不加空格；有明显间隔的（表格的列）才加。没有位置信息时按原来的做法加空格。
        if (previous && !previous.hasEOL && value && !/\s$/.test(value)) {
          const gap = Array.isArray(item.transform) && Array.isArray(previous.transform) && Number.isFinite(previous.width)
            ? item.transform[4] - (previous.transform[4] + previous.width) : null;
          const size = Math.abs(item.height || previous.height || 0) || 10;
          if (gap === null || gap > size * 0.2 || gap < -size) value += " ";
        }
        value += normalizeCjkRadicals(item.str) + (item.hasEOL ? "\n" : "");
        previous = item;
        if (value.length + chars > maxChars)
          throw new Error(`PDF 文本超过 ${maxChars} 字符，请拆分后导入`);
      }
      value = value.replace(/[ \t]+\n/g, "\n").trim();
      pages.push({ page: i, text: value });
      chars += value.length;
      page.cleanup();
    }
    const emptyPages = pages.filter((p) => !p.text).map((p) => p.page);
    if (!allowEmpty && emptyPages.length === pages.length)
      throw new Error(
        "PDF 没有可提取文字，可能是扫描件。请先进行 OCR 并核对结果后再导入",
      );
    const text = pages
      .map(
        (p) =>
          `[PDF 第 ${p.page} 页]\n${p.text || "[本页没有可提取文字，需核对原件]"}`,
      )
      .join("\n\n");
    if (text.length > maxChars)
      throw new Error(`PDF 文本超过 ${maxChars} 字符，请拆分后导入`);
    return {
      text,
      extraction: {
        type: "pdf_text",
        pageCount: pdf.numPages,
        emptyPages,
        originalRetained: false,
      },
    };
  };
  try {
    return await Promise.race([
      extract(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("PDF 解析超时，请拆分或转换为文本后导入")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await task.destroy();
  }
}
