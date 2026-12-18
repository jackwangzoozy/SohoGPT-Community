import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer } from "node:http";
import { setupDb, teardownDb, createUser } from "./helpers";
import { tenant } from "../lib/tenancy";
import { selfCrawl } from "../lib/actors/self-crawl";

// 用例打的是本地服务器；抓取器默认拦内网/示例地址（防 SSRF），这里显式放开。
process.env.SELF_CRAWL_ALLOW_LOCAL = "1";

before(setupDb);
after(teardownDb);

test("自建抓官网的结果按 content 运行导入：$0、可被评分识别为已抓完", async () => {
  const long = "Riyadh hotel supplies distributor of bed linen, towels and bathrobes. Contact sales@127.0.0.1 ".repeat(12);
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<title>Riyadh Supply</title><p>${long}</p>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const user = await createUser(100);
    const t = tenant(user.id);
    const res = await selfCrawl(user.id, [`http://127.0.0.1:${port}/`, "http://127.0.0.1:1/"]);
    assert.equal(res.done.length, 1);
    assert.deepEqual(res.failed, ["http://127.0.0.1:1/"]);
    const runs = await t.actorRuns.list({});
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.status, "SUCCEEDED");
    assert.equal(runs[0]!.channel, "content");
    assert.equal(runs[0]!.actualUsd, 0);
    assert.equal(runs[0]!.imported, true);
    assert.ok(runs[0]!.itemCount >= 1);
  } finally {
    server.close();
  }
});
