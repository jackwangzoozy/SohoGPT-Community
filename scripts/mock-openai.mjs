// 本地 mock：OpenAI 兼容 SSE，用来验证真实流式解析路径（不产生模型费用）
import http from "node:http";
import { mockEmailFromMessages } from "./mock-email.mjs";

http
  .createServer((req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let messages = [];
      try {
        messages = JSON.parse(body).messages || [];
      } catch {
        messages = [];
      }
      const email = mockEmailFromMessages(messages);
      const chunks = email
        ? JSON.stringify(email).match(/.{1,24}/g) || [JSON.stringify(email)]
        : ["你好，", "这是", "真实 SSE ", "解析路径", "测试。"];
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      let i = 0;
      const t = setInterval(() => {
        if (i < chunks.length) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunks[i++] } }] })}\n\n`);
        } else {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          clearInterval(t);
          res.end();
        }
      }, 30);
    });
  })
  .listen(3999, "127.0.0.1", () => console.log("mock openai on 3999"));
