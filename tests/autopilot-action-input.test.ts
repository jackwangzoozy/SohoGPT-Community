import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { setupDb, teardownDb, call } from "./helpers";
import { generationFixture } from "./autopilot-fixture";
before(setupDb);
after(teardownDb);
import { POST as action } from "../app/api/autopilot/campaigns/[id]/actions/route";
test("详情按钮使用的 actions 接口接受 finish_pending，重复点击不重启寻找", async () => {
  const { t, user, campaignId } = await generationFixture();
  await t.campaigns.update(campaignId, { status: "done", pauseReason: "done:goal" });
  const run = () => call(action, "POST", `/api/autopilot/campaigns/${campaignId}/actions`, {
    cookie: user.cookie, params: { id: campaignId }, body: { action: "finish_pending" },
  });
  const together = await Promise.all([run(), run()]);
  assert.deepEqual(together.map(r => r.status), [200, 200]);
  assert.equal((await run()).status, 200);
  assert.equal((await t.campaigns.get(campaignId))!.finishOnly, true);
  assert.equal((await t.campaignEvents.list()).filter(e => e.type === "resumed").length, 1);
});
