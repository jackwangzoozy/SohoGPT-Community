import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 构建目录可覆盖：本地 `next dev` 占着 .next 时，用 NEXT_DIST_DIR=.next-verify 单独跑一次生产构建
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // Docker 部署：生成 .next/standalone（自带最小 node_modules 的 server.js）
  output: "standalone",
  /**
   * 这几个包必须是「外部依赖」，不能让 Turbopack 打进来：
   *
   * - `@electric-sql/pglite`：带 wasm 资源，打包器处理不了，运行时直接从 node_modules 加载。
   * - `pdf-parse` / `pdfjs-dist`：**打包会打断 worker 定位**。pdfjs 在 Node 下的
   *   `GlobalWorkerOptions.workerSrc` 默认是相对串 `"./pdf.worker.mjs"`
   *   （pdfjs-dist/build/pdf.mjs: `GlobalWorkerOptions.workerSrc ||= "./pdf.worker.mjs"`），
   *   指的是「我自己同目录下那个文件」。一旦被 bundle 进 `.next/server/chunks/`，这个相对路径
   *   就变成「去 chunks 目录找 pdf.worker.mjs」，而 bundle 里并没有这个文件 —— 于是每份 PDF 都报
   *   `Setting up fake worker failed: Cannot find module '...\.next\server\chunks\pdf.worker.mjs'`。
   *   保持外部依赖后，pdf.mjs 留在 node_modules/pdfjs-dist/build/ 里，同目录的 worker 自然能找到。
   */
  serverExternalPackages: ["@electric-sql/pglite", "pdf-parse", "pdfjs-dist"],
  /**
   * standalone 的文件追踪按静态 import 走，`./pdf.worker.mjs` 是运行时才拼出来的字符串，追踪不到。
   * 这两条路由会解析 PDF，显式把 worker 带上，否则 Docker 镜像里同样缺文件。
   */
  outputFileTracingIncludes: {
    "/api/company/intake": ["./node_modules/pdfjs-dist/build/pdf.worker.mjs"],
    "/api/files": ["./node_modules/pdfjs-dist/build/pdf.worker.mjs"],
    "/api/chat": ["./node_modules/pdfjs-dist/build/pdf.worker.mjs"],
  },
  // 关掉开发模式左下角的圆形指示器：它会盖住登录页页脚的品牌文字
  devIndicators: false,
};

export default nextConfig;
