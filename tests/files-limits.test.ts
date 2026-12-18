import assert from "node:assert/strict";
import test from "node:test";
import { ACCEPT_DOCS, MAX_BUFFERED_BYTES, MAX_EXCERPT_BYTES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, formatBytes } from "../lib/files-limits";

test("资源库容量口径：单文件 1GB、账号总量 20GB", () => {
  assert.equal(MAX_FILE_BYTES, 1024 * 1024 * 1024);
  assert.equal(MAX_TOTAL_BYTES, 20 * 1024 * 1024 * 1024);
});

test("缓冲上限必须小于单文件上限，否则大文件永远走不到直传这条路", () => {
  assert.ok(MAX_BUFFERED_BYTES < MAX_FILE_BYTES);
  assert.ok(MAX_EXCERPT_BYTES <= MAX_BUFFERED_BYTES);
});

test("formatBytes：整数不带小数，非整数留一位，超过 1GB 换单位", () => {
  assert.equal(formatBytes(0), "0 MB");
  assert.equal(formatBytes(5 * 1024 * 1024), "5 MB");
  assert.equal(formatBytes(1.5 * 1024 * 1024), "1.5 MB");
  assert.equal(formatBytes(1024 * 1024 * 1024), "1 GB");
  assert.equal(formatBytes(20 * 1024 * 1024 * 1024), "20 GB");
  assert.equal(formatBytes(MAX_BUFFERED_BYTES), "32 MB");
});

test("accept 列表覆盖需求里的 Excel / Word / PDF / CSV / 文本 / 常见图片", () => {
  for (const ext of [".xlsx", ".xls", ".docx", ".doc", ".pdf", ".csv", ".txt", ".png", ".jpg", ".jpeg", ".webp"]) {
    assert.ok(ACCEPT_DOCS.split(",").includes(ext), `缺少 ${ext}`);
  }
});
