import { test } from "node:test";
import assert from "node:assert/strict";
import { startChatHeartbeat } from "../lib/chat-heartbeat";
test("0085：模拟工具整整三分钟不返回，每十秒仍有一对心跳和进度；结束后不再发送", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let ping = 0,
    progress = 0;
  const end = startChatHeartbeat(
    () => ping++,
    () => progress++,
    () => {},
  );
  for (let i = 1; i <= 18; i++) {
    t.mock.timers.tick(9999);
    assert.equal(ping, i - 1);
    t.mock.timers.tick(1);
    assert.equal(ping, i);
    assert.equal(progress, i);
  }
  end();
  t.mock.timers.tick(10_000);
  assert.equal(ping, 18);
});
