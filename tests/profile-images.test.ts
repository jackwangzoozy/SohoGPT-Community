/**
 * 公司资料里的图片识别：抽图 + 证书合并两段纯逻辑。
 *
 * 不真调模型 —— 这里验证的是「从文件里抠出哪些图」「认出来的证书怎么并进档案」，
 * 那两段错一次就会把图标当证书、或者把人工填过的认证覆盖掉。
 */
import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import { certificatesFrom, collectImages, mergeCertificates, type CandidateImage, type RecognizedEntry } from "../lib/profile-images";

/** 造一个够过 6KB 下限的「图」：内容不重要，只走体积/格式判断 */
const bigImage = (byte = 0x89, size = 9_000) => Buffer.alloc(size, byte);

async function docxWith(media: { name: string; bytes: Buffer }[]): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  for (const item of media) zip.file(`word/media/${item.name}`, item.bytes);
  return Buffer.from(await zip.generateAsync({ type: "uint8array" }));
}

/* ------------------------------ collectImages ------------------------------ */

test("Word 里的图片按 word/media 抽出来，小图当图标跳过", async () => {
  const docx = await docxWith([
    { name: "image1.png", bytes: bigImage(0x89) },
    { name: "image2.png", bytes: bigImage(0x89, 2_000) }, // 太小 = 图标/装饰
    { name: "image3.jpg", bytes: bigImage(0xff) },
  ]);
  const result = await collectImages(docx, "资质材料.docx");
  assert.equal(result.images.length, 2);
  assert.equal(result.skipped, 1);
  assert.ok(result.images.every((i) => i.label.startsWith("资质材料.docx")));
  assert.match(result.note, /2 张图/);
});

test("抽图数量有上限，剩下的计入 skipped 而不是悄悄丢掉", async () => {
  const docx = await docxWith(Array.from({ length: 9 }, (_, i) => ({ name: `c${i}.png`, bytes: bigImage() })));
  const result = await collectImages(docx, "多图.docx", { max: 3 });
  assert.equal(result.images.length, 3);
  assert.equal(result.skipped, 6);
});

test("图片文件本身就是候选图；太小的直接说明原因", async () => {
  const ok = await collectImages(bigImage(0x89, 20_000), "证书.png");
  assert.equal(ok.images.length, 1);
  assert.equal(ok.images[0]!.mime, "image/png");

  const tiny = await collectImages(bigImage(0x89, 800), "图标.png");
  assert.equal(tiny.images.length, 0);
  assert.equal(tiny.skipped, 1);
  assert.match(tiny.note, /太小|格式/);
});

test("不认识的格式不去猜，直接说没有可识别的图", async () => {
  const result = await collectImages(Buffer.from("not a real doc"), "报价单.xlsx");
  assert.equal(result.images.length, 0);
  assert.match(result.note, /没有|不/);
});

/* ------------------------------ mergeCertificates ------------------------------ */

const cert = (name: string, extra: Partial<{ holder: string; number: string; expiry: string; scope: string; source: string }> = {}) => ({
  name,
  holder: "",
  number: "",
  expiry: "",
  scope: "",
  source: "资质材料.pdf 第 2 页",
  ...extra,
});

test("档案里已有的人工认证不被覆盖，只追加缺的", () => {
  const merged = mergeCertificates("ISO 9001, CE", [cert("ISO9001", { number: "00121Q" }), cert("RoHS")]);
  assert.equal(merged.value, "ISO 9001, CE, RoHS");
  assert.deepEqual(merged.added, ["RoHS"]);
  // 重复的那条也在证据里：图上多出来的「证书号」是新信息
  assert.equal(merged.evidence.length, 2);
  assert.match(merged.evidence[0]!, /ISO9001/);
  assert.match(merged.evidence[0]!, /00121Q/);
  assert.match(merged.evidence[0]!, /第 2 页/);
});

test("大小写和空格差异算同一条认证", () => {
  const merged = mergeCertificates("iso-9001", [cert("ISO 9001")]);
  assert.deepEqual(merged.added, []);
  assert.equal(merged.value, "iso-9001");
});

test("原来空着就把认出来的都填上，并卡在 500 字以内", () => {
  const merged = mergeCertificates("", [cert("CE"), cert("RoHS")]);
  assert.equal(merged.value, "CE, RoHS");
  const many = mergeCertificates("", Array.from({ length: 60 }, (_, i) => cert(`CERT-${i}-${"X".repeat(12)}`)));
  assert.ok(many.value.length <= 500, `超出字段上限：${many.value.length}`);
});

test("证书名为空的结果直接丢掉，不往档案里塞空条目", () => {
  const merged = mergeCertificates("", [cert("   ")]);
  assert.equal(merged.value, "");
  assert.equal(merged.added.length, 0);
});

/* ------------------------------ certificatesFrom ------------------------------ */

test("识别结果带上来源标签，方便追溯这条是哪张图认出来的", () => {
  const images: CandidateImage[] = [
    { label: "手册.pdf 第 5 页", file: "手册.pdf", page: 5, mime: "image/png", dataUrl: "data:image/png;base64,AAAA", bytes: 9000 },
  ];
  const entries: RecognizedEntry[] = [
    { index: 1, readable: true, kind: "certificate", text: "", certifications: [cert("ISO 9001")], notes: "" },
  ];
  const certs = certificatesFrom(entries, images);
  assert.equal(certs.length, 1);
  assert.equal(certs[0]!.source, "手册.pdf 第 5 页");
});
