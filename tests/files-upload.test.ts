/**
 * 资源库上传的两条路：multipart（小文件，顺手抽正文）与 ?direct=1（大文件，流式落盘）。
 *
 * 走 direct 时要保证三件事：字节一个不差、库里记的体积等于真实体积、
 * 半截失败不留下「有记录没文件」。这几条正是 saveFileStream 边写边计数的理由。
 */
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { call, createUser, setupDb, teardownDb } from "./helpers";
import * as files from "../app/api/files/route";
import * as fileById from "../app/api/files/[id]/route";
import { MAX_FILE_BYTES } from "../lib/files-limits";
import { tenant } from "../lib/tenancy";

let dir = "";
const originalFilesDir = process.env.FILES_DIR;

before(async () => {
  await setupDb();
  dir = await mkdtemp(join(tmpdir(), "soho-files-"));
  process.env.FILES_DIR = dir;
});

after(async () => {
  if (originalFilesDir === undefined) delete process.env.FILES_DIR;
  else process.env.FILES_DIR = originalFilesDir;
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  // 磁盘上的临时字节不能留在项目里
  await teardownDb();
});

test("直传（?direct=1）：流式落盘，字节一致，GET 能原样读回", async () => {
  const u = await createUser();
  const body = "col1,col2\n1,2\n3,4\n";

  const up = await call(files.POST, "POST", "/api/files?direct=1", {
    cookie: u.cookie,
    rawBody: body,
    headers: {
      "x-file-name": encodeURIComponent("报价单 2026.csv"),
      "x-file-mime": "text/csv",
    },
  });
  assert.equal(up.status, 200, JSON.stringify(up.json));
  assert.equal(up.json.size, Buffer.byteLength(body));
  const id = String(up.json.id);

  // 文件名解码正确、体积记账正确
  const list = await call(files.GET, "GET", "/api/files", { cookie: u.cookie });
  const row = (list.json.files as { id: string; name: string; size: number }[]).find((f) => f.id === id)!;
  assert.equal(row.name, "报价单 2026.csv");
  assert.equal(row.size, Buffer.byteLength(body));

  const got = await fileById.GET(
    new Request(new URL(`/api/files/${id}`, "http://client099.test"), { headers: { cookie: u.cookie } }),
    { params: Promise.resolve({ id }) } as never,
  );
  assert.equal(got.status, 200);
  assert.equal(got.headers.get("content-type"), "text/csv");
  assert.equal(await got.text(), body);

  // 磁盘上是最终文件，没有 .part 残留（边写边校验的中间产物必须清掉）
  const onDisk = await readdir(dir);
  assert.ok(onDisk.includes(id));
  assert.deepEqual(onDisk.filter((name) => name.endsWith(".part")), []);
});

test("直传：客户端声明的体积超过单文件上限，直接 413，一个字节都不落盘", async () => {
  const u = await createUser();
  const before = await readdir(dir);
  const up = await call(files.POST, "POST", "/api/files?direct=1", {
    cookie: u.cookie,
    rawBody: "x",
    headers: {
      "x-file-name": encodeURIComponent("big.bin"),
      "content-length": String(MAX_FILE_BYTES + 1),
    },
  });
  assert.equal(up.status, 413);
  assert.match(String(up.json.error), /1 GB/);
  assert.deepEqual(await readdir(dir), before);
});

test("缺文件名不认：不能靠一个空名字在库子里造出一条没有名字的记录", async () => {
  const u = await createUser();
  const up = await call(files.POST, "POST", "/api/files?direct=1", { cookie: u.cookie, rawBody: "x", headers: { "content-type": "application/octet-stream" } });
  assert.equal(up.status, 400);
  assert.match(String(up.json.error), /文件名/);
});

test("multipart 小文件仍然能传，GET 返回的上限是 20GB / 单文件 1GB", async () => {
  const u = await createUser();
  const form = new FormData();
  form.append("file", new File(["hello soho"], "note.txt", { type: "text/plain" }));
  const up = await call(files.POST, "POST", "/api/files", { cookie: u.cookie, rawBody: form as unknown as string });
  assert.equal(up.status, 200, JSON.stringify(up.json));
  assert.equal(up.json.size, 10);

  const list = await call(files.GET, "GET", "/api/files", { cookie: u.cookie });
  assert.equal(list.json.limit, 20 * 1024 * 1024 * 1024);
  assert.equal(list.json.maxFile, MAX_FILE_BYTES);
});

/** 造一份最小合法 PDF（结构与本项目 parse-document 的用例一致） */
function pdf(text: string): Buffer {
  const stream = `BT /F1 18 Tf 20 700 Td (${text}) Tj ET`;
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

test("直传的文件也要抽正文：以前直传一律不解析，资源库永远挂「未解析」", async () => {
  const u = await createUser();
  const bytes = pdf("Direct Path Parsed");
  const up = await call(files.POST, "POST", "/api/files?direct=1", {
    cookie: u.cookie,
    rawBody: bytes as unknown as string,
    headers: { "x-file-name": encodeURIComponent("直传.pdf"), "x-file-mime": "application/pdf" },
  });
  assert.equal(up.status, 200, JSON.stringify(up.json));
  assert.equal(up.json.parsed, true, "直传的 PDF 应当已经抽出正文");

  const list = await call(files.GET, "GET", "/api/files", { cookie: u.cookie });
  const row = (list.json.files as { id: string; textPreview: string }[]).find((f) => f.id === up.json.id)!;
  assert.match(row.textPreview, /Direct Path Parsed/, "列表里的预览就是聊天下文要引用的摘录");
});

test("multipart 的 PDF 同样抽正文（供 AI 对话引用）", async () => {
  const u = await createUser();
  const form = new FormData();
  form.append("file", new File([new Uint8Array(pdf("Multipart Parsed"))], "报价.pdf", { type: "application/pdf" }));
  const up = await call(files.POST, "POST", "/api/files", { cookie: u.cookie, rawBody: form as unknown as string });
  assert.equal(up.status, 200, JSON.stringify(up.json));

  const list = await call(files.GET, "GET", "/api/files", { cookie: u.cookie });
  const row = (list.json.files as { id: string; textPreview: string }[]).find((f) => f.id === up.json.id)!;
  assert.match(row.textPreview, /Multipart Parsed/);
});

test("选了公司也能看到未归属文件：先传文件后建公司，文件不该凭空消失", async () => {
  const u = await createUser();
  const up = await call(files.POST, "POST", "/api/files?direct=1", {
    cookie: u.cookie,
    rawBody: "no owner yet",
    headers: { "x-file-name": encodeURIComponent("未归属.txt") },
  });
  assert.equal(up.status, 200, JSON.stringify(up.json));

  await tenant(u.id).companies.insert({
    id: "c-scope",
    name: "后来才建的公司",
    product: "产品",
    description: "",
    advantage: "",
    website: "",
    signature: "",
    createdAt: new Date(),
  });

  const scoped = await call(files.GET, "GET", "/api/files?companyId=c-scope", { cookie: u.cookie });
  const ids = (scoped.json.files as { id: string }[]).map((f) => f.id);
  assert.ok(ids.includes(String(up.json.id)), "未归属文件必须跟着公司视图一起返回");
});
