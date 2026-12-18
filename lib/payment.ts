/**
 * 支付接入框架。
 *
 * - PaymentProvider：createOrder（下单，拿到付款二维码）/ verifyCallback（回调验签 + 解密 + 字段校验）/ ack（平台要求的应答格式）
 * - settleOrder：唯一的“入账”入口（订单状态机 + 幂等 + 金额校验 + 加积分，同一个事务）
 *
 * 信任边界：回调只认平台签名。订单号、金额、交易状态都取自验签/解密后的平台数据，
 * 并与服务端订单表比对；客户端传来的任何字段都不参与入账。
 *
 * 商户密钥只从环境变量读取（支持 *_FILE 指向 docker secret 文件），代码与日志里不出现密钥内容。
 */
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, createSign, createVerify, randomBytes, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { schema, type Tx } from "@/lib/db";
import { asSystem, inTenant } from "@/lib/tenancy";
import { addCredits } from "@/lib/billing";

export type ProviderId = "wechat" | "alipay";

export type CreateOrderInput = {
  orderId: string;
  amountCents: number;
  description: string;
};

export type CreateOrderResult = {
  /** 微信 Native：weixin://wxpay/bizpayurl?pr=...，前端渲染成二维码 */
  codeUrl: string;
};

export type VerifiedPayment = {
  provider: ProviderId;
  /** 平台通知 id（幂等键） */
  eventId: string;
  /** 我方订单号 out_trade_no */
  orderId: string;
  /** 平台交易号 */
  tradeNo: string;
  /** 实付总额（分），以平台为准 */
  amountCents: number;
  currency: string;
  /** 平台交易状态；只有 SUCCESS 才入账 */
  tradeState: string;
  bodySha256: string;
};

export class PaymentError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

export interface PaymentProvider {
  readonly id: ProviderId;
  /** 环境变量是否配齐（且实现可用） */
  configured(): boolean;
  createOrder(input: CreateOrderInput): Promise<CreateOrderResult>;
  /** 验签失败/字段不合法时抛 PaymentError；成功返回平台数据 */
  verifyCallback(req: { headers: Headers; body: string }): Promise<VerifiedPayment>;
  ackOk(): Response;
  ackFail(message: string, status?: number): Response;
}

/* ---------------- 工具 ---------------- */

/** 读取环境变量；VAR_FILE 存在时读文件内容（docker secrets），PEM 中的 \n 字面量还原为换行 */
export function envSecret(name: string): string {
  const file = process.env[`${name}_FILE`];
  const raw = file ? readFileSync(file, "utf8") : process.env[name] || "";
  return raw.includes("\\n") ? raw.replaceAll("\\n", "\n").trim() : raw.trim();
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/* ================= 微信支付 APIv3（Native） ================= */

export type WechatPayConfig = {
  mchId: string;
  appId: string;
  /** 商户 API 证书序列号 */
  mchSerialNo: string;
  /** 商户 API 私钥（PEM） */
  mchPrivateKey: string;
  /** APIv3 密钥（32 字节），用于解密回调 resource */
  apiV3Key: string;
  /** 微信支付公钥（PEM），用于验证回调签名 */
  platformPublicKey: string;
  /** 微信支付公钥 ID（PUB_KEY_ID_...），回调头 Wechatpay-Serial 必须与之相同 */
  platformPublicKeyId: string;
  notifyUrl: string;
  apiBase: string;
};

export function wechatConfigFromEnv(): WechatPayConfig {
  return {
    mchId: process.env.WECHATPAY_MCHID || "",
    appId: process.env.WECHATPAY_APPID || "",
    mchSerialNo: process.env.WECHATPAY_MCH_SERIAL_NO || "",
    mchPrivateKey: envSecret("WECHATPAY_MCH_PRIVATE_KEY"),
    apiV3Key: envSecret("WECHATPAY_APIV3_KEY"),
    platformPublicKey: envSecret("WECHATPAY_PUBLIC_KEY"),
    platformPublicKeyId: process.env.WECHATPAY_PUBLIC_KEY_ID || "",
    notifyUrl: process.env.WECHATPAY_NOTIFY_URL || "",
    apiBase: (process.env.WECHATPAY_API_BASE || "https://api.mch.weixin.qq.com").replace(/\/+$/, ""),
  };
}

type WechatResource = { algorithm: string; ciphertext: string; nonce: string; associated_data?: string };
type WechatNotify = { id?: string; event_type?: string; resource_type?: string; resource?: WechatResource };
type WechatTransaction = {
  mchid?: string;
  appid?: string;
  out_trade_no?: string;
  transaction_id?: string;
  trade_state?: string;
  amount?: { total?: number; payer_total?: number; currency?: string };
};

/** AEAD_AES_256_GCM 解密：密文末尾 16 字节是认证标签 */
export function wechatDecrypt(resource: WechatResource, apiV3Key: string): string {
  if (resource.algorithm !== "AEAD_AES_256_GCM") throw new PaymentError("不支持的加密算法");
  const key = Buffer.from(apiV3Key, "utf8");
  if (key.length !== 32) throw new PaymentError("APIv3 密钥长度必须为 32 字节", 500);
  const data = Buffer.from(resource.ciphertext, "base64");
  if (data.length <= 16) throw new PaymentError("密文无效");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(resource.nonce, "utf8"));
  decipher.setAuthTag(data.subarray(data.length - 16));
  decipher.setAAD(Buffer.from(resource.associated_data ?? "", "utf8"));
  try {
    return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString("utf8");
  } catch {
    throw new PaymentError("回调解密失败");
  }
}

/** 测试/联调用：按微信规则加密 resource（生产代码不调用） */
export function wechatEncryptForTest(plaintext: string, apiV3Key: string, nonce: string, aad: string): WechatResource {
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(apiV3Key, "utf8"), Buffer.from(nonce, "utf8"));
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return { algorithm: "AEAD_AES_256_GCM", ciphertext: enc.toString("base64"), nonce, associated_data: aad };
}

export class WechatPayProvider implements PaymentProvider {
  readonly id = "wechat" as const;
  private privateKey?: KeyObject;
  private publicKey?: KeyObject;

  constructor(
    private cfg: WechatPayConfig = wechatConfigFromEnv(),
    private fetchImpl: typeof fetch = fetch,
    /** 允许的回调时间偏差（秒），防重放 */
    private maxSkewSeconds = 300,
    private now: () => number = () => Date.now(),
  ) {}

  configured() {
    const c = this.cfg;
    return Boolean(
      c.mchId && c.appId && c.mchSerialNo && c.mchPrivateKey && c.apiV3Key && c.platformPublicKey && c.platformPublicKeyId && c.notifyUrl,
    );
  }

  private mchKey() {
    this.privateKey ??= createPrivateKey(this.cfg.mchPrivateKey);
    return this.privateKey;
  }

  private platformKey() {
    this.publicKey ??= createPublicKey(this.cfg.platformPublicKey);
    return this.publicKey;
  }

  /** 请求签名：METHOD\nURL_PATH\nTIMESTAMP\nNONCE\nBODY\n，SHA256withRSA */
  authorization(method: string, urlPath: string, body: string, timestamp = Math.floor(this.now() / 1000), nonce = randomBytes(16).toString("hex")) {
    const message = `${method}\n${urlPath}\n${timestamp}\n${nonce}\n${body}\n`;
    const signature = createSign("RSA-SHA256").update(message).sign(this.mchKey(), "base64");
    return (
      `WECHATPAY2-SHA256-RSA2048 mchid="${this.cfg.mchId}",nonce_str="${nonce}",` +
      `signature="${signature}",timestamp="${timestamp}",serial_no="${this.cfg.mchSerialNo}"`
    );
  }

  async createOrder(input: CreateOrderInput): Promise<CreateOrderResult> {
    if (!this.configured()) throw new PaymentError("微信支付未配置", 503);
    if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) throw new PaymentError("金额无效");
    const path = "/v3/pay/transactions/native";
    const body = JSON.stringify({
      appid: this.cfg.appId,
      mchid: this.cfg.mchId,
      description: input.description.slice(0, 127),
      out_trade_no: input.orderId.replaceAll("-", "").slice(0, 32),
      notify_url: this.cfg.notifyUrl,
      amount: { total: input.amountCents, currency: "CNY" },
    });
    const res = await this.fetchImpl(`${this.cfg.apiBase}${path}`, {
      method: "POST",
      headers: {
        Authorization: this.authorization("POST", path, body),
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as { code_url?: string; code?: string; message?: string };
    if (!res.ok || !data.code_url) {
      throw new PaymentError(`微信下单失败：${data.code ?? res.status} ${data.message ?? ""}`.trim(), 502);
    }
    return { codeUrl: data.code_url };
  }

  async verifyCallback({ headers, body }: { headers: Headers; body: string }): Promise<VerifiedPayment> {
    if (!this.configured()) throw new PaymentError("微信支付未配置", 503);
    const timestamp = headers.get("wechatpay-timestamp") ?? "";
    const nonce = headers.get("wechatpay-nonce") ?? "";
    const signature = headers.get("wechatpay-signature") ?? "";
    const serial = headers.get("wechatpay-serial") ?? "";
    if (!timestamp || !nonce || !signature || !serial) throw new PaymentError("缺少签名头", 401);

    // 1) 只接受我们配置的微信支付公钥
    if (serial !== this.cfg.platformPublicKeyId) throw new PaymentError("签名公钥不匹配", 401);

    // 2) 时间窗口防重放
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(this.now() / 1000 - ts) > this.maxSkewSeconds) {
      throw new PaymentError("回调时间戳超出允许范围", 401);
    }

    // 3) 验签：TIMESTAMP\nNONCE\nBODY\n（body 必须是原始字节，不能先 JSON.parse 再序列化）
    const ok = createVerify("RSA-SHA256").update(`${timestamp}\n${nonce}\n${body}\n`).verify(this.platformKey(), signature, "base64");
    if (!ok) throw new PaymentError("签名验证失败", 401);

    // 4) 解密 resource
    let notify: WechatNotify;
    try {
      notify = JSON.parse(body) as WechatNotify;
    } catch {
      throw new PaymentError("回调报文不是 JSON");
    }
    if (!notify.id || !notify.resource) throw new PaymentError("回调报文缺少字段");
    const tx = JSON.parse(wechatDecrypt(notify.resource, this.cfg.apiV3Key)) as WechatTransaction;

    // 5) 商户号 / 应用号必须是自己的，防止用别的商户的合法通知来冒充
    if (tx.mchid !== this.cfg.mchId || tx.appid !== this.cfg.appId) throw new PaymentError("商户信息不匹配", 401);
    if (!tx.out_trade_no || !tx.transaction_id || typeof tx.amount?.total !== "number") {
      throw new PaymentError("交易数据不完整");
    }

    return {
      provider: "wechat",
      eventId: notify.id,
      orderId: tx.out_trade_no,
      tradeNo: tx.transaction_id,
      amountCents: tx.amount.total,
      currency: tx.amount.currency ?? "CNY",
      tradeState: tx.trade_state ?? "",
      bodySha256: sha256(body),
    };
  }

  /** 微信 APIv3：成功应答 HTTP 200/204 无需报文；失败应答 4XX/5XX + {"code":"FAIL","message":"..."} */
  ackOk() {
    return new Response(null, { status: 204 });
  }

  ackFail(message: string, status = 400) {
    return Response.json({ code: "FAIL", message }, { status: status >= 400 ? status : 400 });
  }
}

/* ================= 支付宝（骨架，验签为伪代码） ================= */

export type AlipayConfig = {
  appId: string;
  /** 应用私钥（PEM），用于请求签名 */
  appPrivateKey: string;
  /** 支付宝公钥（PEM），用于验证异步通知 */
  alipayPublicKey: string;
  notifyUrl: string;
  gateway: string;
};

export function alipayConfigFromEnv(): AlipayConfig {
  return {
    appId: process.env.ALIPAY_APP_ID || "",
    appPrivateKey: envSecret("ALIPAY_APP_PRIVATE_KEY"),
    alipayPublicKey: envSecret("ALIPAY_PUBLIC_KEY"),
    notifyUrl: process.env.ALIPAY_NOTIFY_URL || "",
    gateway: process.env.ALIPAY_GATEWAY || "https://openapi.alipay.com/gateway.do",
  };
}

export class AlipayProvider implements PaymentProvider {
  readonly id = "alipay" as const;
  /** 验签未实现前必须保持 false：configured() 返回 false，回调一律拒绝（fail closed） */
  static readonly implemented = false;

  constructor(private cfg: AlipayConfig = alipayConfigFromEnv()) {}

  configured() {
    return AlipayProvider.implemented && Boolean(this.cfg.appId && this.cfg.appPrivateKey && this.cfg.alipayPublicKey && this.cfg.notifyUrl);
  }

  async createOrder(input: CreateOrderInput): Promise<CreateOrderResult> {
    if (!this.configured()) throw new PaymentError("支付宝未接入", 503);
    /*
     * 伪代码：alipay.trade.precreate（当面付，返回 qr_code）
     *   params = { app_id, method: "alipay.trade.precreate", charset: "utf-8", sign_type: "RSA2",
     *              timestamp, version: "1.0", notify_url,
     *              biz_content: JSON.stringify({ out_trade_no: input.orderId, total_amount: (input.amountCents / 100).toFixed(2), subject: input.description }) }
     *   params.sign = RSA2(按 key 升序拼接 "k=v&k=v"（排除 sign，空值不参与）, appPrivateKey)
     *   resp = POST gateway (application/x-www-form-urlencoded)
     *   验证 resp 的 alipay_trade_precreate_response 签名（同 verifyCallback 第 3 步）
     *   return { codeUrl: resp.alipay_trade_precreate_response.qr_code }
     */
    void input;
    throw new PaymentError("支付宝下单尚未实现", 501);
  }

  async verifyCallback({ body }: { headers: Headers; body: string }): Promise<VerifiedPayment> {
    if (!this.configured()) throw new PaymentError("支付宝未接入", 503);
    const params = new URLSearchParams(body);
    /*
     * 伪代码（支付宝异步通知验签，RSA2）：
     *   1. sign = params.get("sign"); signType = params.get("sign_type")  // 必须为 RSA2
     *   2. content = [...params]
     *        .filter(([k, v]) => k !== "sign" && k !== "sign_type" && v !== "")
     *        .sort(([a], [b]) => a < b ? -1 : 1)
     *        .map(([k, v]) => `${k}=${v}`).join("&")          // v 为 URL 解码后的原值
     *   3. ok = crypto.verify("RSA-SHA256", content, alipayPublicKey, base64(sign))；不通过 → throw PaymentError(401)
     *   4. 校验 app_id === cfg.appId（必要时校验 seller_id）
     *   5. trade_status ∈ { TRADE_SUCCESS, TRADE_FINISHED } 才视为成功
     *   6. 金额：total_amount 是“元”字符串 → 转成分：Math.round(Number(total_amount) * 100)
     *   7. 幂等键 eventId 用 notify_id；orderId = out_trade_no；tradeNo = trade_no
     */
    void params;
    throw new PaymentError("支付宝回调验签尚未实现", 501);
  }

  /** 支付宝要求：处理成功返回纯文本 "success"，否则返回其他内容（会重试） */
  ackOk() {
    return new Response("success", { status: 200, headers: { "Content-Type": "text/plain" } });
  }

  ackFail(message: string, status = 400) {
    return new Response("failure", { status, headers: { "Content-Type": "text/plain", "X-Reason": encodeURIComponent(message) } });
  }
}

/* ================= 注册表 ================= */

const registry: Partial<Record<ProviderId, PaymentProvider>> = {};

export function getProvider(id: string): PaymentProvider | undefined {
  if (id !== "wechat" && id !== "alipay") return undefined;
  registry[id] ??= id === "wechat" ? new WechatPayProvider() : new AlipayProvider();
  return registry[id];
}

/** 测试用：替换某个 provider（例如注入测试密钥） */
export function setProviderForTest(id: ProviderId, p: PaymentProvider | undefined) {
  if (p) registry[id] = p;
  else delete registry[id];
}

/**
 * 是否允许“模拟支付”（POST /api/billing/orders/{id}）：
 * - PAYMENT_MOCK=1 强制开启，PAYMENT_MOCK=0 强制关闭
 * - 默认：该支付方式已接入真实通道 → 关闭；正式部署（production + DATABASE_URL）→ 关闭；其余（本地开发）→ 开启
 */
export function mockPaymentAllowed(method: string) {
  if (process.env.PAYMENT_MOCK === "1") return true;
  if (process.env.PAYMENT_MOCK === "0") return false;
  if (getProvider(method)?.configured()) return false;
  return !(process.env.NODE_ENV === "production" && process.env.DATABASE_URL);
}

/* ================= 入账：状态机 + 幂等 ================= */

export type SettleResult =
  | { result: "accepted"; orderId: string; balance: number; added: number }
  | { result: "duplicate"; orderId: string }
  | { result: "ignored"; orderId: string; reason: string }
  | { result: "review"; orderId: string; reason: string }
  | { result: "unknown_order"; orderId: string };

/** 微信 out_trade_no 去掉了 UUID 的连字符，这里还原后再查 */
function orderIdCandidates(outTradeNo: string) {
  const ids = [outTradeNo];
  if (/^[0-9a-f]{32}$/i.test(outTradeNo)) {
    const h = outTradeNo.toLowerCase();
    ids.push(`${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`);
  }
  return ids;
}

/**
 * 处理一条已验签的支付结果。整个过程在一个系统事务里：
 *   1. 回调流水 (provider, event_id) 唯一 → 同一通知重复推送直接返回 duplicate
 *   2. SELECT … FOR UPDATE 锁定订单行，避免两条并发通知同时入账
 *   3. 校验：支付方式一致、交易成功、币种 CNY、金额 == 服务端订单金额
 *   4. 状态机 pending → paid（条件 UPDATE），命中才加积分
 */
export async function settleOrder(p: VerifiedPayment): Promise<SettleResult> {
  return asSystem(async (tx) => {
    // 1) 幂等：先占位（同一事务内，失败会一起回滚，平台重试时可再次处理）
    const claimed = await tx
      .insert(schema.paymentNotifications)
      .values({
        id: crypto.randomUUID(),
        provider: p.provider,
        eventId: p.eventId,
        orderId: p.orderId,
        providerTradeNo: p.tradeNo,
        amountCents: p.amountCents,
        tradeState: p.tradeState,
        result: "processing",
        bodySha256: p.bodySha256,
        createdAt: new Date(),
      })
      .onConflictDoNothing()
      .returning({ id: schema.paymentNotifications.id });
    if (!claimed.length) return { result: "duplicate", orderId: p.orderId };
    const noteId = claimed[0]!.id;
    const finish = (result: string, orderId: string, reason = "") =>
      tx.update(schema.paymentNotifications).set({ result, orderId, reason }).where(eq(schema.paymentNotifications.id, noteId));

    // 2) 锁订单
    let order: typeof schema.orders.$inferSelect | undefined;
    for (const id of orderIdCandidates(p.orderId)) {
      [order] = await tx.select().from(schema.orders).where(eq(schema.orders.id, id)).for("update").limit(1);
      if (order) break;
    }
    if (!order) {
      await finish("review", p.orderId, "订单不存在");
      return { result: "unknown_order", orderId: p.orderId };
    }

    // 3) 校验
    if (p.tradeState !== "SUCCESS") {
      await finish("ignored", order.id, `交易状态 ${p.tradeState}`);
      return { result: "ignored", orderId: order.id, reason: `交易状态 ${p.tradeState}` };
    }
    const problems: string[] = [];
    if (order.method !== p.provider) problems.push(`支付方式不符（订单 ${order.method}，回调 ${p.provider}）`);
    if (p.currency !== "CNY") problems.push(`币种 ${p.currency}`);
    if (p.amountCents !== order.priceCents) problems.push(`金额不符（订单 ${order.priceCents} 分，实付 ${p.amountCents} 分）`);

    if (order.status === "paid") {
      // 已入账：同一笔交易的另一条通知 → 幂等；不同交易号 → 重复支付，需人工退款
      if (order.providerTradeNo === p.tradeNo) {
        await finish("duplicate", order.id);
        return { result: "duplicate", orderId: order.id };
      }
      const reason = `订单已支付，又收到另一笔交易 ${p.tradeNo}（可能重复支付，需人工退款）`;
      await finish("review", order.id, reason);
      return { result: "review", orderId: order.id, reason };
    }

    if (problems.length || order.status !== "pending") {
      const reason = problems.join("；") || `订单状态 ${order.status}`;
      await tx
        .update(schema.orders)
        .set({ status: "review", providerTradeNo: p.tradeNo, paidAmountCents: p.amountCents })
        .where(and(eq(schema.orders.id, order.id), eq(schema.orders.status, "pending")));
      await finish("review", order.id, reason);
      console.error(`[payment] 订单 ${order.id} 需人工复核：${reason}`);
      return { result: "review", orderId: order.id, reason };
    }

    // 4) 状态机 pending → paid，命中才加积分
    const flipped = await tx
      .update(schema.orders)
      .set({ status: "paid", paidAt: new Date(), providerTradeNo: p.tradeNo, paidAmountCents: p.amountCents })
      .where(and(eq(schema.orders.id, order.id), eq(schema.orders.status, "pending")))
      .returning({ id: schema.orders.id });
    if (!flipped.length) {
      await finish("duplicate", order.id);
      return { result: "duplicate", orderId: order.id };
    }
    const credited = await addCredits(tx, order.userId, order.credits, "recharge", `充值 ${order.credits} 积分（订单 ${order.id}，${p.provider} ${p.tradeNo}）`);
    await finish("accepted", order.id);
    return { result: "accepted", orderId: order.id, balance: credited.balance, added: credited.added };
  });
}

/** 模拟支付也走同一套状态机（仅在 mockPaymentAllowed 时可用；在当前用户的租户事务里执行） */
export async function settleMock(userId: string, orderId: string) {
  return inTenant(userId, async (tx: Tx) => {
    const [order] = await tx
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, orderId), eq(schema.orders.userId, userId)))
      .for("update")
      .limit(1);
    if (!order) return { status: 404 as const };
    const flipped = await tx
      .update(schema.orders)
      .set({ status: "paid", paidAt: new Date(), providerTradeNo: `mock-${order.id}`, paidAmountCents: order.priceCents })
      .where(and(eq(schema.orders.id, order.id), eq(schema.orders.status, "pending")))
      .returning({ id: schema.orders.id });
    if (!flipped.length) return { status: 200 as const, already: true };
    const r = await addCredits(tx, userId, order.credits, "recharge", `充值 ${order.credits} 积分（订单 ${order.id}，模拟支付）`);
    return { status: 200 as const, already: false, balance: r.balance, added: r.added };
  });
}
