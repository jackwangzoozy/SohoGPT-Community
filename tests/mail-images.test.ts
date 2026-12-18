/**
 * 客户来信里的图片：挑哪几张送视觉识别。
 *
 * 只测筛选这段纯逻辑 —— 真跑 IMAP 拉信在本地不现实，而这段最容易出错：
 * 签名档 logo 和跟踪像素全是 image/*，挑错了既烧额度又让模型把 logo 当「客户资料」。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { pickMailImages } from "../lib/mail";

const img = (bytes = 50_000, extra: Record<string, unknown> = {}) => ({ contentType: "image/jpeg", content: Buffer.alloc(bytes, 0xff), ...extra });

test("普通图片附件（≥8KB）会被挑出来", () => {
  const urls = pickMailImages([img()]);
  assert.equal(urls.length, 1);
  assert.match(urls[0]!, /^data:image\/jpeg;base64,/);
});

test("小图（签名 logo、跟踪像素）直接跳过", () => {
  assert.equal(pickMailImages([img(2_000)]).length, 0);
  // 内嵌（cid）图门槛更高：100KB 以下的多半是页脚图标
  assert.equal(pickMailImages([img(50_000, { related: true })]).length, 0);
  assert.equal(pickMailImages([img(150_000, { related: true })]).length, 1);
});

test("只认 PNG / JPG / WEBP，PDF 和 GIF 不送视觉", () => {
  const list = [
    img(50_000, { contentType: "application/pdf" }),
    img(50_000, { contentType: "image/gif" }),
    img(50_000, { contentType: "image/png" }),
  ];
  const urls = pickMailImages(list);
  assert.equal(urls.length, 1);
  assert.match(urls[0]!, /^data:image\/png/);
});

test("一封邮件最多 3 张，且总量不超过 6MB", () => {
  assert.equal(pickMailImages(Array.from({ length: 8 }, () => img())).length, 3);
  // 3 张 2.5MB 就顶到总量上限
  assert.equal(pickMailImages(Array.from({ length: 5 }, () => img(2_500_000))).length, 2);
});

test("没有 content 的附件（只声明了类型）不该被当成图", () => {
  assert.equal(pickMailImages([{ contentType: "image/png", size: 50_000 }]).length, 0);
});
