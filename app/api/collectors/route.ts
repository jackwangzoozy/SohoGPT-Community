import { apifyToken } from "@/lib/env";
import { authed, schema, safeErrorResponse } from "@/lib/tenancy";
import { desc } from "drizzle-orm";
import { z } from "zod";
import { apify, ensureCollectors, getProfile, importRows, inputFor } from "@/lib/collectors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = authed(async ({ t, uid }) => {
  const profiles = await ensureCollectors(uid);
  const runs = (await t.runs.list({ orderBy: desc(schema.runs.createdAt), limit: 20 })).map((r) => ({
    ...r,
    input: JSON.parse(r.input) as unknown,
  }));
  return Response.json({ collectors: profiles, runs, apifyConfigured: Boolean(apifyToken()) });
});

const Body = z.object({
  action: z.enum(["save", "run", "refresh"]),
  id: z.string().optional(),
  taskId: z.string().optional(),
  ready: z.boolean().optional(),
  keywords: z.string().max(2000).optional(),
  location: z.string().max(500).optional(),
  urls: z.string().max(10000).optional(),
  limit: z.number().int().min(1).max(30).optional(),
  budget: z.number().min(0.1).max(20).optional(),
  confirm: z.boolean().optional(),
});

export const POST = authed(async ({ t, uid, req }) => {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "参数错误" }, { status: 400 });
  const b = parsed.data;

  try {
    if (b.action === "save") {
      if (!b.id) return Response.json({ error: "缺少采集器 id" }, { status: 400 });
      const p = await getProfile(uid, b.id);
      if (!p) return Response.json({ error: "采集器不存在" }, { status: 404 });

      const next = {
        taskId: (b.taskId ?? p.taskId).trim(),
        ready: b.ready ?? p.ready,
        keywords: b.keywords ?? p.keywords,
        location: b.location ?? p.location,
        urls: b.urls ?? p.urls,
        limit: b.limit ?? p.limit,
        budget: b.budget ?? p.budget,
      };
      if (next.taskId && !/^[\w~-]{4,40}$/.test(next.taskId)) {
        return Response.json({ error: "Task ID 格式不正确" }, { status: 400 });
      }
      // 启用前必须能通过输入校验
      if (next.ready) inputFor({ ...p, ...next } as never);

      await t.collectors.update(p.id, next);
      return Response.json({ ok: true, profile: { ...p, ...next } });
    }

    if (b.action === "run") {
      const p = b.id ? await getProfile(uid, b.id) : undefined;
      if (!p) return Response.json({ error: "请先配置采集器" }, { status: 400 });
      if (!p.taskId) return Response.json({ error: "请先填写 Apify Task ID" }, { status: 400 });
      if (b.confirm !== true) return Response.json({ error: "需确认真实采集可能产生费用" }, { status: 400 });

      const input = inputFor(p);
      const budget = Math.min(20, Math.max(0.1, p.budget));
      const { data } = await apify(
        `/actor-tasks/${encodeURIComponent(p.taskId)}/runs?maxTotalChargeUsd=${budget}&timeout=300`,
        { method: "POST", body: JSON.stringify(input) },
      );
      const run = {
        id: data.id as string,
        userId: uid,
        collectorId: p.id,
        taskId: p.taskId,
        kind: p.kind,
        status: data.status as string,
        datasetId: (data.defaultDatasetId as string) || "",
        budget,
        input: JSON.stringify(input),
        imported: false,
        importedCount: 0,
        createdAt: new Date(),
      };
      await t.runs.insert(run);
      return Response.json({ ok: true, run });
    }

    // refresh
    if (!b.id) return Response.json({ error: "缺少 run id" }, { status: 400 });
    const run = await t.runs.get(b.id);
    if (!run) return Response.json({ error: "运行记录不存在" }, { status: 404 });

    const { data } = await apify(`/actor-runs/${encodeURIComponent(run.id)}`);
    let added = 0;
    let updated = 0;
    let skipped = 0;
    let imported = run.imported;

    if (data.status === "SUCCEEDED" && !run.imported) {
      const rows = await apify(`/datasets/${encodeURIComponent(data.defaultDatasetId)}/items?clean=true&format=json&limit=500`);
      const r = await importRows(uid, { id: run.id, kind: run.kind }, rows as unknown[]);
      added = r.added;
      updated = r.updated;
      skipped = r.skipped;
      imported = true;
    }

    await t.runs.update(run.id, {
      status: data.status as string,
      datasetId: (data.defaultDatasetId as string) || run.datasetId,
      imported,
      importedCount: run.importedCount + added,
    });

    return Response.json({ ok: true, status: data.status, usageTotalUsd: data.usageTotalUsd ?? null, added, updated, skipped });
  } catch (e) {
    return safeErrorResponse(e, 500);
  }
});
