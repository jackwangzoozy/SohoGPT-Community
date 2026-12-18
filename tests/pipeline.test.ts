import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupDb, teardownDb, createUser } from "./helpers";
import { tenant } from "../lib/tenancy";
import { drainAutopilot, runCampaigns } from "../lib/autopilot/tick";
import { parseModelEmail } from "../lib/write-email";
import { mockEmailFromMessages } from "../scripts/mock-email.mjs";
import type { ChatMessage } from "../lib/ai";

before(setupDb);
after(teardownDb);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("流水线：慢的那封不挡其它家，也不会被下一次扫描重复写", { timeout: 60_000 }, async () => {
  // 不比墙钟时间（机器忙时不可靠），改用“闸门”：慢的那封的模型调用一直挂着，直到测试放行。
  // 扫描如果在等它，就永远返回不了，测试会超时失败；能返回就证明没有被它挡住。
  const prev = process.env.AUTOPILOT_WAIT_MS;
  process.env.AUTOPILOT_WAIT_MS = "300";
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const user = await createUser(1000);
    const t = tenant(user.id);
    await t.companies.insert({ id: "co1", name: "示例家纺有限公司", product: "hotel linen", advantage: "short hotel runs", description: "", website: "https://hemu.test", signature: "He Mu", createdAt: new Date() });
    const notes = "luxury hotel linen rooms in Riyadh for a documented palace purchasing program";
    for (const [id, companyName, email] of [
      ["fast", "Fast Palace Hotel", "buyer@fast-palace.test"],
      ["slow", "Slow Palace Hotel", "buyer@slow-palace.test"],
    ] as const) {
      await t.customers.insert({ id, companyName, email, country: "沙特", notes, website: "", phone: "", stage: "新线索", source: "manual", updatedAt: new Date() });
    }
    await t.campaigns.insert({
      id: "camp", status: "running", countries: JSON.stringify(["沙特"]), buyerTypes: JSON.stringify(["连锁酒店"]), keywords: "hotel linen", excluded: "",
      budgetMode: "fixed_credits", budgetValue: 20, pace: "balanced", automation: "full", smtpId: "", dailyCap: 20, createdAt: new Date(),
      autonomy: "draft", capCredits: 20, companyId: "co1",
    });
    let slowWrites = 0;
    let slowDone = false;
    const complete = async (messages: ChatMessage[]) => {
      const raw = JSON.stringify(messages);
      const email = mockEmailFromMessages(messages);
      assert.ok(email);
      if (raw.includes("Slow Palace")) {
        slowWrites++;
        await gate;
        slowDone = true;
      }
      assert.equal(parseModelEmail(JSON.stringify(email), raw).ok, true);
      return JSON.stringify(email);
    };
    const mailsTo = async () => (await t.emails.list({})).map((m) => m.to).sort();
    const waitFor = async (want: string[]) => {
      for (let i = 0; i < 200; i++) {
        if (JSON.stringify(await mailsTo()) === JSON.stringify(want)) return;
        await sleep(50);
      }
      assert.deepEqual(await mailsTo(), want);
    };

    await runCampaigns(new Date("2026-10-19T12:00:00Z"), complete);
    assert.equal(slowDone, false, "扫描返回时慢的那封还挂着，说明扫描没有等它");
    await waitFor(["buyer@fast-palace.test"]);
    // 慢的还在写，第二次扫描不能再给它开一份
    await runCampaigns(new Date("2026-10-19T12:00:10Z"), complete);
    assert.equal(slowDone, false);
    release();
    await drainAutopilot();
    assert.deepEqual(await mailsTo(), ["buyer@fast-palace.test", "buyer@slow-palace.test"]);
    assert.equal((await t.emails.list({})).filter((m) => m.to === "buyer@slow-palace.test").length, 1);
    assert.ok(slowWrites >= 1);
  } finally {
    release();
    if (prev === undefined) delete process.env.AUTOPILOT_WAIT_MS;
    else process.env.AUTOPILOT_WAIT_MS = prev;
  }
});

test("卖点轮换：优势拆成多条，写信提示词只主打一条并避开已用标题", async () => {
  const { advantageAngles, assembleWriteMessages } = await import("../lib/write-email");
  const angles = advantageAngles("Since 1998 serving 100,000 hotels; OEKO-TEX and ISO certified; patented kapok pillow; ok");
  assert.deepEqual(angles, ["Since 1998 serving 100,000 hotels", "OEKO-TEX and ISO certified", "patented kapok pillow"]);
  const msgs = assembleWriteMessages({
    company: { name: "W", product: "hotel linen", advantage: "a; b", description: "", website: "", signature: "" },
    lead: { companyName: "L", country: "沙特", website: "", email: "x@l.test" },
    research: { business: "", fitScore: 80, fitReasons: [], contacts: [], evidence: [], social: [], gaps: [] } as any,
    angle: "patented kapok pillow",
    usedSubjects: ["Custom Textiles for Your Hotel"],
  });
  assert.match(msgs[0]!.content as string, /只主打这一条卖点：patented kapok pillow/);
  assert.match(msgs[0]!.content as string, /Custom Textiles for Your Hotel/);
  assert.match(msgs[1]!.content as string, /focusAdvantage/);
});
