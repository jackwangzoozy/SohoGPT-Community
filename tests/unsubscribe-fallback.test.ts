import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyByRules, reconcileAiIntent } from "../lib/intent";

test("退订兜底：明确退出、公司移除和营销数据删除不能依赖 AI", () => {
  for (const text of [
    "Opt me out. I did not consent to receive these sales messages.",
    "Remove our company and all associated addresses from your mailing database.",
    "Do not send further promotional communication.",
    "Withdraw my details from your direct-marketing list and confirm no more outreach.",
    "Erase my personal data, including this email address. I object to further direct marketing.",
  ]) {
    assert.equal(classifyByRules("Re: feeding products", text).intent, "退订", text);
    assert.equal(reconcileAiIntent("感兴趣", "Re: feeding products", text), "退订", text);
  }
});

test("退订兜底：产品的数据删除功能、以后联系和被引用的旧信不拉黑", () => {
  for (const text of [
    "Does your app support personal data deletion? Please share the specifications.",
    "We are not reviewing new suppliers now. Contact us next quarter.",
    "Please send pricing.\n\nOn Monday someone wrote:\n> Opt me out.",
  ]) assert.notEqual(classifyByRules("Re: products", text).intent, "退订", text);
});
