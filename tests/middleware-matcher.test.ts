/**
 * 中间件 matcher 的回归：**大文件上传路由必须绕开中间件**。
 *
 * 背景（真实事故）：Next 只要中间件命中，就会把请求体克隆一份给中间件，克隆上限硬编码
 * `DEFAULT_BODY_CLONE_SIZE_LIMIT = 10MB`（node_modules/next/dist/server/body-streams.js）。
 * 超限时它不抛错，而是给两条流都 push(null)，下游以为 body 正常结束 —— 42MB 的 PDF
 * 落盘成 10MB 的残片，PDF 末尾的 xref 丢了，解析报「文件损坏」，用户以为自己的文件坏了。
 *
 * 所以这里直接读 middleware.ts 里的 matcher 原文来验，而不是复制一份正则：
 * 复制一份就只能证明「我抄的正则对」，证明不了「线上跑的正则对」。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/** 取出 matcher 数组里的第一个字符串字面量，编译成 Next 实际用的 `^pattern$` */
function matcherRegExp(): RegExp {
  const src = readFileSync(new URL("../middleware.ts", import.meta.url), "utf8");
  const at = src.indexOf("matcher:");
  assert.notEqual(at, -1, "middleware.ts 里找不到 matcher，测试需要跟着改");
  const literal = src.slice(at).match(/^matcher:\s*\[\s*("(?:[^"\\]|\\.)*")/);
  assert.ok(literal, "matcher 的第一个元素必须是普通字符串字面量");
  return new RegExp(`^${JSON.parse(literal[1]!) as string}$`);
}

test("大文件上传路由不进中间件（否则请求体会被 10MB 克隆上限切断）", () => {
  const re = matcherRegExp();
  // 这两条都走 saveFileStream 流式落盘，鉴权由路由自己的 authed() 负责
  assert.equal(re.test("/api/company/intake"), false, "公司资料导入必须绕开中间件");
  assert.equal(re.test("/api/files"), false, "资源库上传必须绕开中间件");
  // 子路径同样不该被中间件碰：下载/删除也在 /api/files 下
  assert.equal(re.test("/api/files/abc123"), false);
});

test("其余接口与页面照旧走中间件鉴权", () => {
  const re = matcherRegExp();
  for (const path of ["/", "/customers", "/api/customers", "/api/chat", "/api/company", "/settings"]) {
    assert.equal(re.test(path), true, `${path} 不该被排除在中间件之外`);
  }
});

test("静态资源依旧跳过中间件（登录页品牌图不能裂）", () => {
  const re = matcherRegExp();
  for (const path of ["/_next/static/chunk.js", "/brand/demofeed-logo-color-trim.png", "/favicon.ico", "/icon.png"]) {
    assert.equal(re.test(path), false, `${path} 应当跳过中间件`);
  }
});
