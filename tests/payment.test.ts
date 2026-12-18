/**
 * 任务 3：微信支付回调验签 + 幂等 + 金额校验。
 * 用测试生成的 RSA 密钥对模拟“商户私钥 / 微信支付公钥”，按 APIv3 规则签名并加密回调报文。
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { generateKeyPairSync, createSign, createVerify, randomBytes } from "node:crypto";
import { call, createUser, setupDb, teardownDb, userRow, schema } from "./helpers";
import { setProviderForTest, WechatPayProvider, wechatEncryptForTest, type WechatPayConfig } from "../lib/payment";
import { asSystem } from "../lib/tenancy";
import { eq } from "drizzle-orm";
import * as notify from "../app/api/billing/notify/[provider]/route";
import * as orders from "../app/api/billing/orders/route";
import * as order from "../app/api/billing/orders/[id]/route";

const pem = () =>
  generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
const platform = pem(); // 模拟微信支付平台
const merchant = pem(); // 模拟商户
const apiV3Key = randomBytes(16).toString("hex"); // 32 个字符

const cfg: WechatPayConfig = {
  mchId: "1900000001",
  appId: "wx_test_app",
  mchSerialNo: "MCH_SERIAL",
  mchPrivateKey: merchant.privateKey,
  apiV3Key,
  platformPublicKey: platform.publicKey,
  platformPublicKeyId: "PUB_KEY_ID_TEST",
  notifyUrl: "https://example.com/api/billing/notify/wechat",
  apiBase: "https://wechat.mock",
};

const createdOrders: { body: Record<string, unknown>; authorization: string }[] = [];
const fakeFetch: typeof fetch = async (_url, init) => {
  createdOrders.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown>, authorization: new Headers(init?.headers).get("authorization") ?? "" });
  return Response.json({ code_url: "weixin://wxpay/bizpayurl?pr=test" });
};

function callback(opts: {
  outTradeNo: string;
  total: number;
  eventId?: string;
  tradeNo?: string;
  state?: string;
  mchid?: string;
  ts?: number;
  signWith?: string;
  serial?: string;
  tamper?: (body: string) => string;
}) {
  const plaintext = JSON.stringify({
    mchid: opts.mchid ?? cfg.mchId,
    appid: cfg.appId,
    out_trade_no: opts.outTradeNo,
    transaction_id: opts.tradeNo ?? `4200${Date.now()}`,
    trade_state: opts.state ?? "SUCCESS",
    amount: { total: opts.total, payer_total: opts.total, currency: "CNY", payer_currency: "CNY" },
  });
  let body = JSON.stringify({
    id: opts.eventId ?? crypto.randomUUID(),
    create_time: new Date().toISOString(),
    event_type: "TRANSACTION.SUCCESS",
    resource_type: "encrypt-resource",
    resource: { ...wechatEncryptForTest(plaintext, apiV3Key, randomBytes(6).toString("hex"), "transaction"), original_type: "transaction" },
  });
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const nonce = randomBytes(8).toString("hex");
  const signature = createSign("RSA-SHA256").update(`${ts}\n${nonce}\n${body}\n`).sign(opts.signWith ?? platform.privateKey, "base64");
  if (opts.tamper) body = opts.tamper(body);
  return {
    rawBody: body,
    headers: {
      "content-type": "application/json",
      "wechatpay-timestamp": ts,
      "wechatpay-nonce": nonce,
      "wechatpay-signature": signature,
      "wechatpay-serial": opts.serial ?? cfg.platformPublicKeyId,
    },
    params: { provider: "wechat" },
  };
}

async function newOrder(cookie: string, packageId = "pkg-starter") {
  const r = await call(orders.POST, "POST", "/api/billing/orders", { cookie, body: { packageId, method: "wechat", amountCents: 1, priceCents: 1 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json as { orderId: string; amountCents: number; mode: string; codeUrl: string };
}

const outTradeNo = (orderId: string) => orderId.replaceAll("-", "");

before(async () => {
  await setupDb();
  setProviderForTest("wechat", new WechatPayProvider(cfg, fakeFetch));
});
after(async () => {
  setProviderForTest("wechat", undefined);
  await teardownDb();
});

test("下单：金额取服务端套餐（客户端传的 amountCents=1 被忽略），请求带商户签名", async () => {
  const u = await createUser(0);
  const o = await newOrder(u.cookie);
  assert.equal(o.mode, "live");
  assert.equal(o.amountCents, 7000);
  assert.equal(o.codeUrl, "weixin://wxpay/bizpayurl?pr=test");
  const sent = createdOrders.at(-1)!;
  assert.deepEqual(sent.body.amount, { total: 7000, currency: "CNY" });
  assert.equal(sent.body.out_trade_no, outTradeNo(o.orderId));
  // Authorization 头可以用商户公钥验证
  const m = /nonce_str="([^"]+)",signature="([^"]+)",timestamp="([^"]+)"/.exec(sent.authorization)!;
  const msg = `POST\n/v3/pay/transactions/native\n${m[3]}\n${m[1]}\n${JSON.stringify(sent.body)}\n`;
  assert.ok(createVerify("RSA-SHA256").update(msg).verify(merchant.publicKey, m[2]!, "base64"));
});

test("正确签名的回调：入账一次；同一通知重放 / 并发重复推送都不会重复加积分", async () => {
  const u = await createUser(0);
  const o = await newOrder(u.cookie);
  const cb = callback({ outTradeNo: outTradeNo(o.orderId), total: 7000, eventId: "evt-1", tradeNo: "T1" });

  const first = await call(notify.POST, "POST", "/api/billing/notify/wechat", cb);
  assert.equal(first.status, 204);
  assert.equal((await userRow(u.id))!.credits, 1000);

  // 重放同一条（同 event id）× 20 并发
  const replays = await Promise.all(Array.from({ length: 20 }, () => call(notify.POST, "POST", "/api/billing/notify/wechat", cb)));
  assert.ok(replays.every((r) => r.status === 204));
  // 同一笔交易换了 event id 再推一次
  const again = await call(notify.POST, "POST", "/api/billing/notify/wechat", callback({ outTradeNo: outTradeNo(o.orderId), total: 7000, eventId: "evt-2", tradeNo: "T1" }));
  assert.equal(again.status, 204);

  assert.equal((await userRow(u.id))!.credits, 1000, "只加一次");
  const st = await call(order.GET, "GET", `/api/billing/orders/${o.orderId}`, { cookie: u.cookie, params: { id: o.orderId } });
  assert.equal(st.json.status, "paid");
});

test("并发：20 条不同 event id 的同一笔成功通知同时到达，只入账一次", async () => {
  const u = await createUser(0);
  const o = await newOrder(u.cookie);
  const rs = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      call(notify.POST, "POST", "/api/billing/notify/wechat", callback({ outTradeNo: outTradeNo(o.orderId), total: 7000, eventId: `c-${i}`, tradeNo: "TC" })),
    ),
  );
  assert.ok(rs.every((r) => r.status === 204));
  assert.equal((await userRow(u.id))!.credits, 1000);
  const txs = await asSystem((tx) => tx.select().from(schema.transactions).where(eq(schema.transactions.userId, u.id)));
  assert.equal(txs.length, 1);
});

test("签名错误 / 被篡改 / 公钥 ID 不符 / 时间戳过期 / 别的商户号 → 拒绝且不入账", async () => {
  const u = await createUser(0);
  const o = await newOrder(u.cookie);
  const otn = outTradeNo(o.orderId);
  const attacker = pem();
  const cases = {
    wrongKey: callback({ outTradeNo: otn, total: 7000, signWith: attacker.privateKey }),
    tampered: callback({ outTradeNo: otn, total: 7000, tamper: (b) => b.replace('"event_type":"TRANSACTION.SUCCESS"', '"event_type":"TRANSACTION.SUCCESS "') }),
    wrongSerial: callback({ outTradeNo: otn, total: 7000, serial: "PUB_KEY_ID_OTHER" }),
    stale: callback({ outTradeNo: otn, total: 7000, ts: Math.floor(Date.now() / 1000) - 3600 }),
    otherMerchant: callback({ outTradeNo: otn, total: 7000, mchid: "1999999999" }),
  };
  for (const [name, cb] of Object.entries(cases)) {
    const r = await call(notify.POST, "POST", "/api/billing/notify/wechat", cb);
    assert.ok(r.status >= 400, `${name} 应被拒绝，实际 ${r.status}`);
    assert.equal(r.json.code, "FAIL");
  }
  // 没有任何签名头：客户端伪造“我付过了”
  const forged = await call(notify.POST, "POST", "/api/billing/notify/wechat", {
    params: { provider: "wechat" },
    body: { out_trade_no: otn, trade_state: "SUCCESS", amount: { total: 7000 } },
  });
  assert.equal(forged.status, 401);
  assert.equal((await userRow(u.id))!.credits, 0);
});

test("金额不符（实付 1 分）→ 不入账，订单进入人工复核", async () => {
  const u = await createUser(0);
  const o = await newOrder(u.cookie);
  const r = await call(notify.POST, "POST", "/api/billing/notify/wechat", callback({ outTradeNo: outTradeNo(o.orderId), total: 1, tradeNo: "TX-cheap" }));
  assert.equal(r.status, 204, "已验签并记录，告诉平台停止重试");
  assert.equal((await userRow(u.id))!.credits, 0);
  const st = await call(order.GET, "GET", `/api/billing/orders/${o.orderId}`, { cookie: u.cookie, params: { id: o.orderId } });
  assert.equal(st.json.status, "review");
});

test("非 SUCCESS 状态不入账；真实通道开启时模拟支付接口返回 403", async () => {
  const u = await createUser(0);
  const o = await newOrder(u.cookie);
  const r = await call(notify.POST, "POST", "/api/billing/notify/wechat", callback({ outTradeNo: outTradeNo(o.orderId), total: 7000, state: "NOTPAY" }));
  assert.equal(r.status, 204);
  assert.equal((await userRow(u.id))!.credits, 0);

  const mock = await call(order.POST, "POST", `/api/billing/orders/${o.orderId}`, { cookie: u.cookie, params: { id: o.orderId } });
  assert.equal(mock.status, 403);
  assert.equal((await userRow(u.id))!.credits, 0);
});

test("支付宝骨架：未实现前回调一律拒绝（fail closed）", async () => {
  const r = await call(notify.POST, "POST", "/api/billing/notify/alipay", {
    params: { provider: "alipay" },
    rawBody: "out_trade_no=x&trade_status=TRADE_SUCCESS&total_amount=6.00&sign=fake",
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  assert.equal(r.status, 503);
});
