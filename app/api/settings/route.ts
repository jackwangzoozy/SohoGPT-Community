import { isAdminUser, requireAdmin } from "@/lib/admin";
import { mailboxLimit } from "@/lib/mail-safety";
import { parseCompanyIds } from "@/lib/company-bind";
import { COMPANY_PROFILE_LIMITS as PROFILE_LIMITS, encodeProfileList, withProfileArrays } from "@/lib/company-profile";
import { NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { authed, schema, safeErrorResponse } from "@/lib/tenancy";
import { assertTimezone, DEFAULT_TIMEZONE } from "@/lib/schedule";
import { z } from "zod";
import { CommercialPolicySchema } from "@/lib/commercial-policy";
import { ProductCatalogSchema } from "@/lib/product-catalog";
import { secretOf, sendGuard, smtpTransport } from "@/lib/mail";
import { connectImap, describeImapFailure, imapClientConfig } from "@/lib/imap";
import { sealSecret } from "@/lib/secret-box";
import { mailPreset } from "@/lib/mail-presets";

export const runtime = "nodejs";

const CompanyBody = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, "请填写公司名称"),
  product: z.string().default(""),
  description: z.string().default(""),
  advantage: z.string().default(""),
  website: z.string().default(""),
  signature: z.string().max(PROFILE_LIMITS.signature).default(""),
  /** 签名图片：files 表的文件 id，空串表示只有文字签名 */
  signatureImageId: z.string().max(64).default(""),
  tone: z.string().max(500).default(""),
  whatsapp: z.string().max(PROFILE_LIMITS.whatsapp).default(""),
  // 写作标准 v2（0055）
  foundedYear: z.preprocess((v) => (v === "" || v == null ? null : Number(v)), z.number().int().min(1800, "成立年份不对").max(2100, "成立年份不对").nullable()).default(null),
  mainCategories: z.string().max(PROFILE_LIMITS.mainCategories).default(""),
  senderName: z.string().max(PROFILE_LIMITS.senderName).default(""),
  senderTitle: z.string().max(PROFILE_LIMITS.senderTitle).default(""),
  senderEmail: z.union([z.literal(""), z.string().email("签名邮箱格式不对")]).default(""),
  /*
   * 0038：对齐 sohogpt 公司档案的字段。
   * 列表型四项（markets / buyerPersonas / applications / profileEvidence）允许传数组，
   * 也允许传「每行一个」的文本 —— 统一由 lib/company-profile 的 encodeProfileList 收口。
   */
  industry: z.string().max(PROFILE_LIMITS.industry).default(""),
  markets: z.union([z.array(z.string()), z.string()]).default([]),
  certifications: z.string().max(PROFILE_LIMITS.certifications).default(""),
  profileSource: z.string().max(PROFILE_LIMITS.profileSource).default(""),
  buyerPersonas: z.union([z.array(z.string()), z.string()]).default([]),
  applications: z.union([z.array(z.string()), z.string()]).default([]),
  differentiators: z.string().max(PROFILE_LIMITS.differentiators).default(""),
  brandPositioning: z.string().max(PROFILE_LIMITS.brandPositioning).default(""),
  deliveryCapabilities: z.string().max(PROFILE_LIMITS.deliveryCapabilities).default(""),
  contentExclusions: z.string().max(PROFILE_LIMITS.contentExclusions).default(""),
  commercialPolicy: CommercialPolicySchema.optional(),
  productCatalog: ProductCatalogSchema.optional(),
  profileEvidence: z.union([z.array(z.string()), z.string()]).default([]),
});

const SmtpBody = z.object({
  id: z.string().optional(),
  name: z.string().default(""),
  email: z.string().email("请输入完整发件邮箱"),
  host: z.string().regex(/^[a-z0-9.-]+$/i, "请输入有效邮箱服务器域名"),
  port: z.union([z.literal(465), z.literal(587)]),
  user: z.string().min(1),
  /** 旧方式：服务器环境变量名。页面已不再显示，留着兼容老数据。 */
  secretEnv: z.union([z.literal(""), z.string().regex(/^[A-Z][A-Z0-9_]{1,79}$/, "授权码变量名应为大写字母、数字和下划线")]).default(""),
  /** 页面填写的授权码；只写不读，留空表示不修改。 */
  secret: z.string().trim().max(200).default(""),
  companyIds: z.array(z.string()).default([]),
  dailyLimit: z.number().int().min(1).max(500),
  /** 同一个邮箱、同一个授权码同时建成收信邮箱（用来同步回信和退信）。 */
  alsoImap: z.boolean().default(false),
});

const ImapBody = z.object({
  id: z.string().optional(),
  name: z.string().default(""),
  email: z.string().email("请输入完整发件邮箱"),
  host: z.string().regex(/^[a-z0-9.-]+$/i, "请输入有效邮箱服务器域名"),
  port: z.literal(993),
  user: z.string().min(1),
  /** 旧方式：服务器环境变量名。页面已不再显示，留着兼容老数据。 */
  secretEnv: z.union([z.literal(""), z.string().regex(/^[A-Z][A-Z0-9_]{1,79}$/, "授权码变量名应为大写字母、数字和下划线")]).default(""),
  /** 页面填写的授权码；只写不读，留空表示不修改。 */
  secret: z.string().trim().max(200).default(""),
  /** 绑定公司（可多选）：收到回信时用来判断归哪家 */
  companyIds: z.array(z.string()).default([]),
});

/** 返回给页面时去掉密文，只告诉它“有没有授权码”。 */
function mask<T extends { secretEnv: string; secretEnc: string }>(row: T) {
  const { secretEnc: _drop, ...rest } = row;
  void _drop;
  return { ...rest, configured: Boolean(secretOf(row)) };
}

export const GET = authed(async ({ t, uid }) => {
  const companies = await t.companies.list();
  const smtp = await t.smtpAccounts.list();
  const imap = await t.imapAccounts.list();
  const me = await t.me();

  return NextResponse.json({
    canManageWarmup: await isAdminUser(uid),
    timezone: me?.timezone || DEFAULT_TIMEZONE,
    matrix: { maxBrandsPerCustomer: me?.maxBrandsPerCustomer ?? 2, brandCooldownDays: me?.brandCooldownDays ?? 30, lockOnReply: me?.lockOnReply ?? true },
    companies: companies.map((c) => withProfileArrays(c)),
    smtpAccounts: smtp.map((s) => ({ ...mask(s), ...mailboxLimit(s, new Date(), me?.timezone || DEFAULT_TIMEZONE), companyIds: parseCompanyIds(s.companyIds) })),
    imapAccounts: imap.map((s) => ({ ...mask(s), companyIds: parseCompanyIds(s.companyIds) })),
  });
});

export const POST = authed(async ({ t, uid, req }) => {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const action = body?.action;

  try {
    if (action === "timezone.save") {
      const timezone = z.string().trim().min(1).parse(body?.timezone);
      assertTimezone(timezone);
      await t.atomic(async (_s, tx) => {
        await tx.update(schema.users).set({ timezone }).where(eq(schema.users.id, uid));
      });
      return NextResponse.json({ ok: true, timezone });
    }

    if (action === "matrix.save") {
      const p = z
        .object({
          maxBrandsPerCustomer: z.number().int().min(1).max(20),
          brandCooldownDays: z.number().int().min(0).max(365),
          lockOnReply: z.boolean(),
        })
        .parse(body);
      await t.atomic(async (_s, tx) => {
        await tx.update(schema.users).set(p).where(eq(schema.users.id, uid));
      });
      return NextResponse.json({ ok: true, ...p });
    }

    if (action === "smtp.warmup") {
      await requireAdmin(uid);
      const p = z.object({ id: z.string().min(1), skipWarmup: z.boolean(), overrideDailyLimit: z.number().int().min(1).max(500) }).parse(body);
      const hit = await t.smtpAccounts.update(p.id, { skipWarmup: p.skipWarmup, overrideDailyLimit: p.overrideDailyLimit });
      return NextResponse.json(hit ? { ok: true } : { error: "邮箱不存在" }, { status: hit ? 200 : 404 });
    }
    if (action === "smtp.pause") {
      const id = z.string().parse(body?.id);
      const paused = z.boolean().parse(body?.paused);
      const hit = await t.smtpAccounts.update(id, { paused, pauseReason: paused ? "手动停用" : "" });
      if (!hit) return NextResponse.json({ error: "邮箱不存在" }, { status: 404 });
      return NextResponse.json({ ok: true });
    }

    if (action === "company.save") {
      const p = CompanyBody.parse(body);
      /** 列表型字段统一在这里编码成 JSON 字符串，页面/工具传数组或文本都行 */
      const profile = {
        industry: p.industry,
        markets: encodeProfileList(p.markets),
        certifications: p.certifications,
        profileSource: p.profileSource,
        buyerPersonas: encodeProfileList(p.buyerPersonas),
        applications: encodeProfileList(p.applications),
        differentiators: p.differentiators,
        brandPositioning: p.brandPositioning,
        deliveryCapabilities: p.deliveryCapabilities,
        contentExclusions: p.contentExclusions,
        ...(p.commercialPolicy ? { commercialPolicy: p.commercialPolicy } : {}),
        ...(p.productCatalog ? { productCatalog: p.productCatalog } : {}),
        profileEvidence: encodeProfileList(p.profileEvidence),
      };
      if (p.id) {
        const hit = await t.companies.update(p.id, {
          name: p.name, product: p.product, description: p.description, advantage: p.advantage, website: p.website, signature: p.signature,
          signatureImageId: p.signatureImageId,
          tone: p.tone, whatsapp: p.whatsapp,
          foundedYear: p.foundedYear, mainCategories: p.mainCategories, senderName: p.senderName, senderTitle: p.senderTitle, senderEmail: p.senderEmail,
          ...profile,
        });
        if (!hit) return NextResponse.json({ error: "公司不存在" }, { status: 404 });
        return NextResponse.json({ ok: true, id: p.id });
      }
      const id = crypto.randomUUID();
      await t.companies.insert({
        id, name: p.name, product: p.product, description: p.description,
        advantage: p.advantage, website: p.website, signature: p.signature, signatureImageId: p.signatureImageId, tone: p.tone, whatsapp: p.whatsapp,
        foundedYear: p.foundedYear, mainCategories: p.mainCategories, senderName: p.senderName, senderTitle: p.senderTitle, senderEmail: p.senderEmail,
        ...profile,
        createdAt: new Date(),
      });
      return NextResponse.json({ ok: true, id });
    }

    if (action === "company.delete") {
      const id = z.string().parse(body?.id);
      const used = await Promise.all([
        t.customerCompanyLinks.count(eq(schema.customerCompanyLinks.companyId, id)),
        t.files.count(eq(schema.files.companyId, id)),
        t.emails.count(eq(schema.emails.companyId, id)),
        t.conversations.count(eq(schema.conversations.companyId, id)),
        t.campaigns.count(eq(schema.campaigns.companyId, id)),
      ]);
      if (used.some(Boolean)) return NextResponse.json({ error: "这家公司已有客户、邮件、资源、对话或托管任务，不能删除" }, { status: 409 });
      if (!(await t.companies.remove(id))) return NextResponse.json({ error: "公司不存在" }, { status: 404 });
      return NextResponse.json({ ok: true });
    }

    if (action === "smtp.save") {
      const p = SmtpBody.parse(body);
      const companies = await t.companies.list();
      if (p.companyIds.some((id) => !companies.some((company) => company.id === id))) {
        return NextResponse.json({ error: "邮箱绑定的品牌不存在，请重新选择本账号的品牌" }, { status: 400 });
      }
      const email = p.email.toLowerCase();
      const values = {
        name: p.name, email, host: p.host, port: p.port,
        user: p.user, secretEnv: p.secretEnv, companyIds: JSON.stringify(p.companyIds), dailyLimit: p.dailyLimit,
        ...(p.secret ? { secretEnc: sealSecret(p.secret) } : {}),
      };
      let id = p.id || "";
      if (id) {
        const skipWarmup = sql`case when lower(${schema.smtpAccounts.email}) <> ${email} then false else ${schema.smtpAccounts.skipWarmup} end`;
        const boundAt = sql`case when lower(${schema.smtpAccounts.email}) <> ${email} then now() else ${schema.smtpAccounts.boundAt} end`;
        if (!(await t.smtpAccounts.update(id, { ...values, skipWarmup: skipWarmup as unknown as boolean, boundAt: boundAt as unknown as Date }))) return NextResponse.json({ error: "邮箱不存在" }, { status: 404 });
      } else {
        if (!p.secret && !p.secretEnv) return NextResponse.json({ error: "请填写邮箱授权码" }, { status: 400 });
        id = crypto.randomUUID();
        await t.smtpAccounts.insert({ id, ...values });
      }
      if (p.alsoImap) {
        const saved = await t.smtpAccounts.get(id);
        const preset = mailPreset(email);
        const imapValues = {
          name: p.name, email, host: preset?.imapHost || p.host.replace(/^smtp\./i, "imap."), port: 993 as const, user: p.user,
          secretEnv: saved?.secretEnv ?? "", secretEnc: saved?.secretEnc ?? "",
          companyIds: JSON.stringify(p.companyIds),
        };
        const existing = (await t.imapAccounts.list()).find((x) => x.email === email);
        if (existing) await t.imapAccounts.update(existing.id, imapValues);
        else await t.imapAccounts.insert({ id: crypto.randomUUID(), ...imapValues });
      }
      return NextResponse.json({ ok: true, id });
    }

    /** 用已保存的授权码登录一次 SMTP，不发信，只验证账号和授权码对不对。 */
    if (action === "smtp.verify") {
      const id = z.string().parse(body?.id);
      const row = await t.smtpAccounts.get(id);
      if (!row) return NextResponse.json({ error: "邮箱不存在" }, { status: 404 });
      try {
        const transport = await smtpTransport(row);
        await transport.verify();
        transport.close();
        return NextResponse.json({ ok: true });
      } catch (e) {
        const msg = (e as Error).message || "连接失败";
        const hint = /auth|535|534|password|credentials|登录/i.test(msg) ? "授权码或登录账号不对（注意填的是邮箱后台生成的授权码，不是登录密码）" : msg;
        return NextResponse.json({ ok: false, error: hint }, { status: 400 });
      }
    }

    /**
     * 发送测试邮件（对齐 sohogpt 的 mail-test）：真的走 SMTP 发一封，确认「不只是连得上，
     * 而是真的能投递」。收件人默认发件人自己；服务器设了 MAIL_SEND_MODE 时按护栏走。
     */
    if (action === "smtp.test") {
      const id = z.string().parse(body?.id);
      const to = z.string().trim().email("测试邮件收件人格式不对").parse(body?.to);
      const row = await t.smtpAccounts.get(id);
      if (!row) return NextResponse.json({ error: "邮箱不存在" }, { status: 404 });
      const guard = sendGuard();
      if (guard.mode === "off") {
        return NextResponse.json({ error: "服务器当前关闭了真实发信（MAIL_SEND_MODE=off），测试邮件没有发出" }, { status: 400 });
      }
      const target = guard.mode === "redirect" ? guard.to : to;
      let transport: Awaited<ReturnType<typeof smtpTransport>> | null = null;
      try {
        transport = await smtpTransport(row);
        const info = await transport.sendMail({
          from: row.email,
          to: target,
          subject: `测试邮件 · SohoGPT2.0 · ${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`,
          text: [
            "这是一封从 SohoGPT2.0 发出的测试邮件。",
            "",
            `发件账号：${row.email}`,
            `SMTP 服务器：${row.host}:${row.port}`,
            `原定收件人：${to}`,
            guard.mode === "redirect" ? `（服务器设了测试重定向，实际发到 ${target}）` : "",
            "",
            "收到这封信说明授权码和服务器都正常。",
          ].filter(Boolean).join("\n"),
        });
        transport.close();
        return NextResponse.json({ ok: true, messageId: info.messageId, to: target, redirected: guard.mode === "redirect" });
      } catch (e) {
        transport?.close();
        const msg = (e as Error).message || "发送失败";
        const hint = /auth|535|534|password|credentials|登录/i.test(msg)
          ? "授权码或登录账号不对（注意填的是邮箱后台生成的授权码，不是登录密码）"
          : /spam|blocked|rejected|55\d/i.test(msg)
            ? `服务器拒收：${msg}`
            : msg;
        return NextResponse.json({ ok: false, error: hint }, { status: 400 });
      }
    }

    /** 用已保存的授权码真实登录一次 IMAP 并打开收件箱（对齐 sohogpt 的 imap-verify） */
    if (action === "imap.verify") {
      const id = z.string().parse(body?.id);
      const row = await t.imapAccounts.get(id);
      if (!row) return NextResponse.json({ error: "邮箱不存在" }, { status: 404 });
      const pass = secretOf(row);
      if (!pass) return NextResponse.json({ ok: false, error: "这个收信邮箱还没有授权码，先填上并保存" }, { status: 400 });
      const { ImapFlow } = await import("imapflow");
      const client = new ImapFlow(imapClientConfig({ host: row.host, port: row.port, user: row.user, pass }));
      try {
        await connectImap(client, row.host, row.port);
        const lock = await client.getMailboxLock("INBOX");
        const box = client.mailbox as { exists?: number } | false | null;
        const exists = box && typeof box === "object" ? box.exists ?? 0 : 0;
        lock.release();
        await client.logout().catch(() => {});
        return NextResponse.json({ ok: true, messages: exists, email: row.email });
      } catch (e) {
        await client.logout().catch(() => {});
        return NextResponse.json({ ok: false, error: describeImapFailure(row.host, row.port, e) }, { status: 400 });
      }
    }

    if (action === "smtp.delete") {
      const id = z.string().parse(body?.id);
      if (!(await t.smtpAccounts.remove(id))) return NextResponse.json({ error: "邮箱不存在" }, { status: 404 });
      return NextResponse.json({ ok: true });
    }

    if (action === "imap.save") {
      const p = ImapBody.parse(body);
      const companies = await t.companies.list();
      if (p.companyIds.some((id) => !companies.some((company) => company.id === id))) {
        return NextResponse.json({ error: "绑定的公司不存在，请重新选择本账号的公司" }, { status: 400 });
      }
      const values = {
        name: p.name, email: p.email.toLowerCase(), host: p.host, port: p.port, user: p.user, secretEnv: p.secretEnv,
        companyIds: JSON.stringify(p.companyIds),
        ...(p.secret ? { secretEnc: sealSecret(p.secret) } : {}),
      };
      if (!p.id && !p.secret && !p.secretEnv) return NextResponse.json({ error: "请填写邮箱授权码" }, { status: 400 });
      if (p.id) {
        if (!(await t.imapAccounts.update(p.id, values))) return NextResponse.json({ error: "邮箱不存在" }, { status: 404 });
        return NextResponse.json({ ok: true, id: p.id });
      }
      const id = crypto.randomUUID();
      await t.imapAccounts.insert({ id, ...values });
      return NextResponse.json({ ok: true, id });
    }

    if (action === "imap.delete") {
      const id = z.string().parse(body?.id);
      if (!(await t.imapAccounts.remove(id))) return NextResponse.json({ error: "邮箱不存在" }, { status: 404 });
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: "未知操作" }, { status: 400 });
  } catch (e) {
    return safeErrorResponse(e, 400, "参数错误");
  }
});
