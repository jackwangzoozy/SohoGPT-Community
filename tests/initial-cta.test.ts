import assert from "node:assert/strict";
import { test } from "node:test";
import { CTA_STYLES } from "../lib/write-email";

test("首封默认请求不能和禁止约会议、禁止无条件寄样的写作规则冲突", () => {
  assert.ok(CTA_STYLES.length >= 3);
  for (const cta of CTA_STYLES) assert.doesNotMatch(cta, /电话|会议|寄到哪里|寄样|call|meeting/i);
});
