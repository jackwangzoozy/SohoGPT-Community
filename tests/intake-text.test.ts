import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import { extractDocument } from "../lib/parse-document";
import { composeIntakeText, websiteFromText } from "../lib/company-intake";

/**
 * 导入公司资料的三块纯逻辑：
 *  - `websiteFromText`：从资料里认出官网（认错就会去抓别人的站）
 *  - `composeIntakeText`：资料 + 官网正文的预算分配（官网太长会把资料挤掉）
 *  - `extractDocument`：读到了什么 / 为什么没读到（决定页面上那句话）
 */

/* ------------------------------ websiteFromText ------------------------------ */

test("认得出带协议和 www 的官网，并归一到注册域", () => {
  assert.equal(websiteFromText("官网：https://www.acme-global.com/about-us"), "https://acme-global.com");
  assert.equal(websiteFromText("网站 www.acmetex.com.cn/products?page=2"), "https://acmetex.com.cn");
  assert.equal(websiteFromText("Website: http://acme.example.org"), "https://acme.example.org");
});

test("链接尾巴上的标点不当成域名的一部分", () => {
  assert.equal(websiteFromText("（官网 https://acme-lighting.com）。"), "https://acme-lighting.com");
  assert.equal(websiteFromText("详见 https://acme-lighting.com, 谢谢"), "https://acme-lighting.com");
});

test("平台页、图片、裸域名一律不认 —— 宁缺勿错", () => {
  // 社交/B2B 平台不是「这家公司的官网」
  assert.equal(websiteFromText("我们的 LinkedIn：https://www.linkedin.com/company/acme"), "");
  assert.equal(websiteFromText("https://acme.en.alibaba.com/"), "");
  // 图片/文档链接不是官网
  assert.equal(websiteFromText("https://acme-lighting.com/assets/catalog.pdf"), "");
  // 裸域名不认：公司资料里到处是 ISO9001:2015、e.g. 这类点号组合
  assert.equal(websiteFromText("产品符合 ISO9001:2015，详情见 acme.com"), "");
  assert.equal(websiteFromText("没有任何网址"), "");
});

/* ------------------------------ composeIntakeText ------------------------------ */

test("资料在前、官网在后，各自带来源小标题", () => {
  const text = composeIntakeText({
    docText: "我们是灯具工厂，主营 LED 投光灯。",
    docName: "产品手册.pdf",
    site: { url: "https://acme.com", pages: [{ url: "https://acme.com/about", title: "About", text: "Since 2008." }] },
  });
  assert.ok(text.startsWith("【来源：上传的资料「产品手册.pdf」】"));
  assert.ok(text.includes("我们是灯具工厂"));
  assert.ok(text.includes("【来源：官网 https://acme.com（自动遍历）】"));
  assert.ok(text.includes("Since 2008."));
  assert.ok(text.indexOf("产品手册.pdf") < text.indexOf("官网 https://acme.com"));
});

test("官网正文有预算上限，不会把资料挤掉", () => {
  const doc = "D".repeat(50_000);
  const text = composeIntakeText({
    docText: doc,
    site: { url: "https://acme.com", pages: [{ text: "S".repeat(100_000) }] },
  });
  const sitePart = text.slice(text.indexOf("【来源：官网"));
  assert.equal(sitePart.length < 100_000, true, "官网正文必须被截断");
  assert.equal((text.match(/D/g) ?? []).length, 42_000, "资料保留自己的 42k 预算");
});

test("没有官网、或官网没抓到内容时，只剩资料本身", () => {
  assert.equal(composeIntakeText({ docText: "只有资料" }), "【来源：上传的资料】\n只有资料");
  assert.ok(!composeIntakeText({ docText: "只有资料", site: { url: "https://acme.com", pages: [] } }).includes("官网"));
  assert.equal(composeIntakeText({}), "");
});

test("官网图片的识别结果单独成段，且从官网预算里出，不抢资料的额度", () => {
  const text = composeIntakeText({
    docText: "D".repeat(50_000),
    site: {
      url: "https://acme.com",
      pages: [{ text: "S".repeat(50_000) }],
      images: "图1：ISO9001:2015 证书，编号 00121Q30012R0M，有效期至 2027-06-30",
    },
  });
  assert.ok(text.includes("【来源：官网 https://acme.com 的图片（视觉识别）】"));
  assert.ok(text.includes("00121Q30012R0M"));
  assert.equal((text.match(/D/g) ?? []).length, 42_000, "资料仍是完整的 42k");
  // 图片段落 + 官网正文合起来仍在 18k 以内
  const sitePart = text.slice(text.indexOf("【来源：官网"));
  assert.ok(sitePart.length <= 18_000, `官网部分超预算：${sitePart.length}`);
});

test("只有官网图片、没有正文时也要带上（正文全在 JS 渲染的站就是这样）", () => {
  const text = composeIntakeText({
    site: { url: "https://acme.com", pages: [], images: "图1：CE 证书，编号 CE-2024-8891" },
  });
  assert.ok(text.includes("CE-2024-8891"));
});

/* ------------------------------ extractDocument ------------------------------ */

test("HTML 去标签后只留正文", async () => {
  const result = await extractDocument(
    Buffer.from("<html><head><style>.a{color:red}</style></head><body><h1>Acme Lighting</h1><p>LED 投光灯工厂</p><script>var a=1</script></body></html>"),
    "profile.html",
  );
  assert.match(result.text, /Acme Lighting/);
  assert.match(result.text, /LED 投光灯工厂/);
  assert.ok(!result.text.includes("var a=1"));
  assert.ok(!result.text.includes("color:red"));
});

test("RTF control word 被剥掉，GBK 汉字按 ansicpg 还原", async () => {
  // \'b5\'c6 = 灯，\'be\'df = 具（GBK 双字节）
  const rtf = String.raw`{\rtf1\ansi\ansicpg936\deff0{\fonttbl{\f0 SimSun;}}\f0 \'b5\'c6\'be\'df Acme Lighting\par LED floodlight factory}`;
  const result = await extractDocument(Buffer.from(rtf), "profile.rtf");
  assert.match(result.text, /灯具 Acme Lighting/);
  assert.match(result.text, /LED floodlight factory/);
});

test("PPTX 取每页文字节点，按页分段", async () => {
  const zip = new JSZip();
  zip.file("ppt/slides/slide1.xml", "<p:sld><a:t>Acme Lighting</a:t><a:t>LED floodlight</a:t></p:sld>");
  zip.file("ppt/slides/slide2.xml", "<p:sld><a:t>MOQ 500pcs</a:t></p:sld>");
  zip.file("ppt/slides/slide10.xml", "<p:sld><a:t>Certificate CE</a:t></p:sld>");
  const result = await extractDocument(await zip.generateAsync({ type: "nodebuffer" }), "deck.pptx");
  assert.match(result.text, /\[Slide 1\]\nAcme Lighting\nLED floodlight/);
  assert.match(result.text, /\[Slide 2\]\nMOQ 500pcs/);
  // 按数字排序，不是按字符串排序（slide10 不能排到 slide2 前面）
  assert.ok(result.text.indexOf("MOQ 500pcs") < result.text.indexOf("Certificate CE"));
});

/** 只有一页、没有文字层的 PDF（模拟扫描件）：能解析，但抽不出字 */
function scannedPdf(): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>",
    "<< /Length 0 >>\nstream\n\nendstream",
  ];
  let source = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const [i, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(source));
    source += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(source);
  source += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  source += offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  source += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(source);
}

test("扫描件被标成 scanned，并说明没有文字层", async () => {
  const result = await extractDocument(scannedPdf(), "scan.pdf");
  assert.equal(result.scanned, true);
  assert.equal(result.readable, false);
  assert.equal(result.text, "");
  assert.match(result.note, /没有文字层|扫描件/);
});

test("有视觉钩子时扫描件走 OCR，结果带「扫描件」说明", async () => {
  const result = await extractDocument(scannedPdf(), "scan.pdf", {
    ocr: async () => ({ text: "Acme Lighting Co., Ltd. 主营 LED 投光灯，年产能 200 万件。" }),
  });
  assert.equal(result.scanned, true);
  assert.match(result.text, /Acme Lighting/);
  assert.equal(result.readable, true);
  assert.match(result.note, /视觉模型/);
});

test("视觉钩子带回的原因会被带进 note（比如额度用完）", async () => {
  const result = await extractDocument(scannedPdf(), "scan.pdf", {
    ocr: async () => ({ text: "", note: "Gemini和GLM免费额度已用完！" }),
  });
  assert.equal(result.scanned, true);
  assert.equal(result.readable, false);
  assert.match(result.note, /免费额度已用完/);
});

test("旧版 .doc 给出「另存为」的明确提示，而不是含糊的扫描件", async () => {
  const result = await extractDocument(Buffer.from("hello"), "legacy.doc");
  assert.equal(result.text, "");
  assert.match(result.note, /另存为 \.docx 或 PDF/);
});

/* ------------------------------ 图片当资料 ------------------------------ */

test("图片文件当资料导入：整张交给视觉模型转录，而不是报「不支持的类型」", async () => {
  const png = Buffer.alloc(9_000, 0x89);
  let got = "";
  const result = await extractDocument(png, "资质证书.png", {
    ocr: async (images) => {
      got = images[0] ?? "";
      return { text: "资质证书 ISO9001:2015 证书编号 00121Q30012R0M 有效期至 2027-06-30" };
    },
  });
  assert.match(got, /^data:image\/png;base64,/);
  assert.equal(result.scanned, true);
  assert.equal(result.readable, true);
  assert.equal(result.pages, 1);
  assert.match(result.text, /00121Q30012R0M/);
  assert.match(result.note, /视觉模型/);
});

test("图片没有视觉钩子时如实说「没有文字层」，不假装读过", async () => {
  const result = await extractDocument(Buffer.alloc(9_000, 0x89), "cert.jpg");
  assert.equal(result.scanned, true);
  assert.equal(result.readable, false);
  assert.equal(result.text, "");
  assert.match(result.note, /没有文字层/);
});

test("太大或认不出的图片也要给出原因", async () => {
  const huge = await extractDocument(Buffer.alloc(4_500_000, 0x89), "big.png", { ocr: async () => ({ text: "x" }) });
  assert.match(huge.note, /超过 4MB/);

  const blank = await extractDocument(Buffer.alloc(9_000, 0x89), "blank.png", {
    ocr: async () => ({ text: "", note: "Gemini和GLM免费额度已用完！" }),
  });
  assert.match(blank.note, /免费额度已用完/);
});
