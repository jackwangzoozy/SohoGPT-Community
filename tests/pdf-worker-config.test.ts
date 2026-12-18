/**
 * pdf.worker 定位的回归（真实事故，已上线踩过一次）。
 *
 * 现象：公司档案里上传 PDF，报
 *   `Setting up fake worker failed: Cannot find module '...\.next\server\chunks\pdf.worker.mjs'`
 * 原因：pdf-parse 依赖的 pdfjs 在 Node 下把 `GlobalWorkerOptions.workerSrc` 默认成相对串
 *   `"./pdf.worker.mjs"`，指的是「与 pdf.mjs 同目录的那个文件」。Turbopack 把 pdf-parse 打进
 *   `.next/server/chunks/` 之后，这个相对路径就去 chunks 目录找，而 bundle 里没有这个文件。
 * 修法：把 pdf-parse / pdfjs-dist 列为外部依赖，让它们留在 node_modules 里。
 *
 * 这条测试钉的是「配置别再被改回去」，因为问题只在生产构建里出现，开发模式和单测都发现不了。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import nextConfig from "../next.config";

test("pdf-parse / pdfjs-dist 必须是外部依赖（否则 pdf.worker.mjs 找不到）", () => {
  const external = nextConfig.serverExternalPackages ?? [];
  assert.ok(external.includes("pdf-parse"), "pdf-parse 被打包进 chunks 后，worker 的相对路径会失效");
  assert.ok(external.includes("pdfjs-dist"), "pdfjs-dist 同样要外部化");
});

test("standalone 产物要把 pdf.worker.mjs 一起带上", () => {
  const includes = nextConfig.outputFileTracingIncludes ?? {};
  const routes = ["/api/company/intake", "/api/files"] as const;
  for (const route of routes) {
    const globs = includes[route] ?? [];
    assert.ok(
      globs.some((g) => g.includes("pdf.worker.mjs")),
      `${route} 会解析 PDF，必须显式追踪 pdf.worker.mjs`,
    );
  }
});
