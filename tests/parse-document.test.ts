import assert from "node:assert/strict";
import test from "node:test";
import { utils, write } from "xlsx";
import { extractDocument, extractText, inspectPdf } from "../lib/parse-document";

// 最小 DOCX ZIP 包，内含 [Content_Types].xml、关系文件和 word/document.xml。
// 样本与测试生成的 PDF/XLSX 均只在内存中使用，不写文件。
const docx = Buffer.from(
  "UEsDBBQAAAAIAI8JUl2sbhJangAAANwAAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbF2PsQ7CMBBDf6XKitqrGBhQ24UdGPiBU3JtI5pLlBwF/p4EpA6Mlu1nubu9A6Xq5RZOvZpFwhEg6ZkcpsYH4uyMPjqULOMEAfUdJ4J92x5AexZiqaUw1NBdVorRGqquGOWMjnoFTx8NGK8fLiebTFPV6Vcry73CEBarUaxnWNn8bdZ+HK2mrV9oIXpNKVme3NJsjkPLu4KHoYPvqeEDUEsDBBQAAAAIAI8JUl1hey9DiQAAAPIAAAALAAAAX3JlbHMvLnJlbHONzzsOAiEQBuCrEA6ws1pYGKCy2dZ4AQLDIy6PDBj19lJYrMbCcuaffH9GnHHVPZbcQqyNPdKam+Sh93oEaCZg0m0qFfNIXKGk+xjJQ9Xmqj3Cfp4PQFuDK7E12WIlp8XuOLs8K/5jF+eiwVMxt4S5/6j4uhiyJo9d8nshC/a9ngbLQQn4eFG9AFBLAwQUAAAACACPCVJdUGXQFoQAAACjAAAAEQAAAHdvcmQvZG9jdW1lbnQueG1ssym3SslPLs1NzStRqMjNySu2KrdVyigpKbDS1y9OzkjNTSzWyy9IzQPKpeUX5SaWALlF6frl+UUpBUX5yanFxZl56bk5+kYGBmb6uYmZeUp2NuVWSfkplSC6AEQUgYgSO4/UnJx8hXCgRoUnO9Y+m9Zuow8SBpFFYLIATEK06iOcZQcAUEsBAhQDFAAAAAgAjwlSXaxuElqeAAAA3AAAABMAAAAAAAAAAAAAAIABAAAAAFtDb250ZW50X1R5cGVzXS54bWxQSwECFAMUAAAACACPCVJdYXsvQ4kAAADyAAAACwAAAAAAAAAAAAAAgAHPAAAAX3JlbHMvLnJlbHNQSwECFAMUAAAACACPCVJdUGXQFoQAAACjAAAAEQAAAAAAAAAAAAAAgAGBAQAAd29yZC9kb2N1bWVudC54bWxQSwUGAAAAAAMAAwC5AAAANAIAAAAA",
  "base64",
);

function pdf(text: string): Buffer {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let source = "%PDF-1.4\n";
  const offsets = [0];
  for (const [i, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(source));
    source += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(source);
  source += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  source += offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  source += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(source);
}

test("PDF 文本抽取且不转移或修改调用方 Buffer", async () => {
  const input = pdf("Hello PDF");
  const original = Buffer.from(input);
  assert.match(await extractText(input, "sample.PDF"), /Hello PDF/);
  assert.deepEqual(input, original);
});

test("PDF 体检：截断 / 非 PDF / 加密 各给各的下一步", async () => {
  const good = pdf("Hello PDF");
  assert.equal(inspectPdf(good), null);

  // 末尾被砍掉：PDF 的 xref 在文件尾部，少一点就解不开（下载中断、网盘只给分片都长这样）
  const truncated = good.subarray(0, good.length - 30);
  assert.equal(inspectPdf(truncated), "truncated");
  assert.match((await extractDocument(truncated, "cut.pdf")).note, /没有下载完整/);

  // 只是把别的文件改了扩展名
  const notPdf = Buffer.from("这其实是一个 txt 文件，只是名字叫 pdf");
  assert.equal(inspectPdf(notPdf), "not-pdf");
  assert.match((await extractDocument(notPdf, "fake.pdf")).note, /不是 PDF/);

  // 有密码保护
  const encrypted = Buffer.concat([good, Buffer.from("\ntrailer /Encrypt 5 0 R\n%%EOF\n")]);
  assert.equal(inspectPdf(encrypted), "encrypted");
  assert.match((await extractDocument(encrypted, "locked.pdf")).note, /密码保护/);
});

test("DOCX 文本抽取包含 Unicode", async () => {
  assert.equal((await extractText(docx, "sample.docx")).trim(), "Hello Word 中文");
});

test("XLSX 包括所有工作表的名称和单元格", async () => {
  const workbook = utils.book_new();
  utils.book_append_sheet(workbook, utils.aoa_to_sheet([["产品", "数量"], ["灯具", 42]]), "Products");
  utils.book_append_sheet(workbook, utils.aoa_to_sheet([["备注", "测试"]]), "Notes");
  const text = await extractText(write(workbook, { type: "buffer", bookType: "xlsx" }), "sample.XLSX");
  assert.match(text, /\[Products\]\n产品\t数量\n灯具\t42/);
  assert.match(text, /\[Notes\]\n备注\t测试/);
});

test("文本格式继续支持 UTF-8，输出截断到 60000", async () => {
  for (const extension of ["txt", "md", "csv", "json", "log", "tsv"]) {
    assert.equal(await extractText(Buffer.from("中文"), `sample.${extension}`), "中文");
  }
  assert.equal(await extractText(Buffer.from("字".repeat(60_001)), "large.txt"), "字".repeat(60_000));
});

test("XLSX 截断是整个文档的上限，不是每张表分别计数", async () => {
  const workbook = utils.book_new();
  for (const name of ["First", "Second", "Third"]) {
    utils.book_append_sheet(workbook, utils.aoa_to_sheet([["x".repeat(30_000)]]), name);
  }
  const text = await extractText(write(workbook, { type: "buffer", bookType: "xlsx" }), "large.xlsx");
  assert.equal(text.length, 60_000);
  assert.ok(text.includes("[Second]"));
  assert.ok(!text.includes("[Third]"));
});

test("空文件、未知扩展名、5 MiB 边界", async () => {
  assert.equal(await extractText(Buffer.alloc(0), "empty.pdf"), "");
  assert.equal(await extractText(Buffer.from("hello"), "legacy.doc"), "");
  assert.equal(await extractText(Buffer.alloc(5 * 1024 * 1024, "x"), "limit.txt"), "x".repeat(60_000));
  assert.equal(await extractText(Buffer.alloc(5 * 1024 * 1024 + 1), "too-big.docx"), "");
});

test("三种解析失败均返回空串而非 reject", async () => {
  for (const extension of ["pdf", "docx", "xlsx"]) {
    // 损坏 ZIP 头也能使宽松的 SheetJS 解析器进入真正的失败路径。
    assert.equal(await extractText(Buffer.from("PK\x03\x04broken"), `corrupt.${extension}`), "");
  }
});
