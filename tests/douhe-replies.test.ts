import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { classifyByRules, type ReplyIntent } from "../lib/intent";
import { classifyDeterministic, type FixtureIntent } from "../lib/reply-classify";

type Reply = { id: string; text: string; expectedIntent: FixtureIntent; difficulty: string };

const replies = JSON.parse(readFileSync(new URL("./fixtures/douhe/replies.json", import.meta.url), "utf8")) as Reply[];

const TO_RULE: Record<FixtureIntent, ReplyIntent | ""> = {
  inquiry: "询价",
  interested: "感兴趣",
  not_now: "暂不需要",
  reject: "拒绝",
  unsubscribe: "退订",
  auto_reply: "自动回复",
  other: "其他",
  bounce: "",
};

test("确定性分类覆盖全部回信，规则回退单独报告准确率", () => {
  assert.equal(replies.length, 60);
  const detMiss: string[] = [];
  const ruleMiss: string[] = [];
  const byIntent = new Map<string, { n: number; hit: number }>();
  for (const reply of replies) {
    const got = classifyDeterministic(reply.text);
    if (got !== reply.expectedIntent) detMiss.push(`${reply.id} 期望 ${reply.expectedIntent} 得到 ${got}`);
    const rule = classifyByRules("", reply.text).intent;
    const expected = TO_RULE[reply.expectedIntent];
    const bucket = byIntent.get(reply.expectedIntent) ?? { n: 0, hit: 0 };
    bucket.n += 1;
    const pass = expected !== "" && rule === expected;
    if (pass) bucket.hit += 1;
    else ruleMiss.push(`${reply.id} ${reply.difficulty} 期望 ${reply.expectedIntent} 规则得到 ${rule}`);
    byIntent.set(reply.expectedIntent, bucket);
  }
  assert.deepEqual(detMiss, []);
  const ruleHits = replies.length - ruleMiss.length;
  const lines = [...byIntent.entries()].map(([intent, stat]) => `${intent} ${stat.hit}/${stat.n}`);
  console.log(`确定性分类 ${replies.length - detMiss.length}/${replies.length}`);
  console.log(`规则回退 ${ruleHits}/${replies.length}（${Math.round((ruleHits / replies.length) * 1000) / 10}%）`);
  console.log(lines.join("；"));
  console.log(ruleMiss.join("\n"));
  assert.ok(ruleHits >= 28, "规则兜底不得退回修复前的表现");
  assert.equal(byIntent.get("unsubscribe")?.hit, byIntent.get("unsubscribe")?.n, "明确退订必须全部识别");
});
