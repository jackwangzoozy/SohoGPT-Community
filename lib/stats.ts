/**
 * 运营统计（任务 10）。全部只读，在当前用户的租户事务里执行（应用层 user_id 条件 + RLS 双保险）。
 * 日期按 STATS_TZ（默认 Asia/Shanghai）切天。
 */
import { and, count, eq, gte, inArray, like, notInArray, sql } from "drizzle-orm";
import { schema } from "@/lib/db";
import { inTenant } from "@/lib/tenancy";

export const STAGES = ["新线索", "已联系", "跟进中", "报价中", "成交", "失败"] as const;

const tz = () => (/^[A-Za-z_]+\/[A-Za-z_]+$/.test(process.env.STATS_TZ ?? "") ? process.env.STATS_TZ! : "Asia/Shanghai");

/** 本地日期（YYYY-MM-DD）列表，最早一天在前 */
export function dayKeys(days: number, now = new Date(), zone = tz()) {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i--) out.push(fmt.format(new Date(now.getTime() - i * 86400_000)));
  return [...new Set(out)];
}

export type Stats = {
  range: { days: number; from: string; to: string; timezone: string };
  funnel: { stage: string; count: number }[];
  totals: { customers: number; collectedLeads: number; collectorRuns: number; suppressed: number; bounced: number; sent: number; creditsSpent: number };
  sendsByDay: { day: string; sent: number; received: number }[];
  creditsByDay: { day: string; spent: number; added: number }[];
};

export async function getStats(userId: string, days = 30): Promise<Stats> {
  const zone = tz();
  // 时区作为字面量内联（已用正则校验为 Area/City 格式）：GROUP BY 需要与 SELECT 完全相同的表达式，参数化后 $1≠$6 会报错
  const zoneSql = sql.raw(`'${zone}'`);
  const keys = dayKeys(days, new Date(), zone);
  const since = new Date(Date.now() - (days + 1) * 86400_000); // 多取一天，切天后再按 keys 过滤
  const C = schema.customers;
  const E = schema.emails;
  const T = schema.transactions;

  return inTenant(userId, async (tx) => {
    // 1) 漏斗：各阶段客户数
    //    select stage, count(*) from customers where user_id = $1 group by stage
    const byStage = await tx
      .select({ stage: C.stage, n: count() })
      .from(C)
      .where(eq(C.userId, userId))
      .groupBy(C.stage);

    // 2) 按天发信 / 收信
    //    发信时间取 coalesce(sending_at, scheduled_at, created_at)，只统计 sent（已确认投递）
    //    select to_char(<时间> at time zone $tz, 'YYYY-MM-DD') d, status, count(*) ... group by d, status
    const sentAt = sql`coalesce(${E.sendingAt}, ${E.scheduledAt}, ${E.createdAt})`;
    const sentDay = sql<string>`to_char(${sentAt} at time zone ${zoneSql}, 'YYYY-MM-DD')`;
    const mailRows = await tx
      .select({ day: sentDay, status: E.status, n: count() })
      .from(E)
      .where(and(eq(E.userId, userId), inArray(E.status, ["sent", "received"]), gte(sentAt, since.toISOString())))
      .groupBy(sentDay, E.status);

    // 3) 按天积分：消耗（delta < 0）与充值/兑换/退回（delta > 0）
    //    select to_char(created_at at time zone $tz, 'YYYY-MM-DD') d,
    //           sum(case when delta < 0 then -delta else 0 end) spent,
    //           sum(case when delta > 0 then delta else 0 end) added
    //    from transactions where user_id = $1 and created_at >= $since group by d
    const txDay = sql<string>`to_char(${T.createdAt} at time zone ${zoneSql}, 'YYYY-MM-DD')`;
    const creditRows = await tx
      .select({
        day: txDay,
        spent: sql<number>`coalesce(sum(case when ${T.delta} < 0 then -${T.delta} else 0 end), 0)::int`,
        added: sql<number>`coalesce(sum(case when ${T.delta} > 0 then ${T.delta} else 0 end), 0)::int`,
      })
      .from(T)
      .where(and(eq(T.userId, userId), gte(T.createdAt, since)))
      .groupBy(txDay);

    // 4) 采集线索：来源是采集任务（source 为 run id，而非 manual/import/ai）的客户数；以及采集运行次数
    const [collected] = await tx
      .select({ n: count() })
      .from(C)
      .where(and(eq(C.userId, userId), notInArray(C.source, ["manual", "import", "ai", ""])));
    const [runs] = await tx.select({ n: count() }).from(schema.runs).where(eq(schema.runs.userId, userId));

    // 5) 抑制 / 退信：禁止联系名单条数；被识别为退信的邮件数（error 以“退信：”开头，任务 7 写入）
    const [sup] = await tx.select({ n: count() }).from(schema.suppressed).where(eq(schema.suppressed.userId, userId));
    const [bounced] = await tx
      .select({ n: sql<number>`count(distinct ${E.to})::int` })
      .from(E)
      .where(and(eq(E.userId, userId), like(E.error, "退信：%")));

    const stageMap = new Map(byStage.map((r) => [r.stage, r.n]));
    const keySet = new Set(keys);
    const sends = new Map(keys.map((k) => [k, { day: k, sent: 0, received: 0 }]));
    for (const r of mailRows) {
      const slot = sends.get(r.day);
      if (!slot) continue;
      if (r.status === "sent") slot.sent += r.n;
      else slot.received += r.n;
    }
    const credits = new Map(keys.map((k) => [k, { day: k, spent: 0, added: 0 }]));
    for (const r of creditRows) {
      if (!keySet.has(r.day)) continue;
      const slot = credits.get(r.day)!;
      slot.spent += Number(r.spent);
      slot.added += Number(r.added);
    }
    const sendsByDay = [...sends.values()];
    const creditsByDay = [...credits.values()];

    return {
      range: { days, from: keys[0]!, to: keys[keys.length - 1]!, timezone: zone },
      funnel: STAGES.map((stage) => ({ stage, count: stageMap.get(stage) ?? 0 })),
      totals: {
        customers: byStage.reduce((n, r) => n + r.n, 0),
        collectedLeads: collected?.n ?? 0,
        collectorRuns: runs?.n ?? 0,
        suppressed: sup?.n ?? 0,
        bounced: bounced?.n ?? 0,
        sent: sendsByDay.reduce((n, d) => n + d.sent, 0),
        creditsSpent: creditsByDay.reduce((n, d) => n + d.spent, 0),
      },
      sendsByDay,
      creditsByDay,
    };
  });
}
