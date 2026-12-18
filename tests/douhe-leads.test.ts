import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { qualifyDouheBatch, type DouheLead } from "../lib/douhe-leads";

const leads = JSON.parse(readFileSync(new URL("./fixtures/douhe/leads.json", import.meta.url), "utf8")) as DouheLead[];

test("SohoGPT2.0线索按预期合格或不合格，重复域名不再合格", () => {
  assert.equal(leads.length, 40);
  assert.ok(leads.every((l) => l.email.endsWith(".example")));
  const rows = qualifyDouheBatch(leads);
  const misses = rows.filter((row) => row.score.qualified !== row.lead.expectedQualified);
  assert.deepEqual(
    misses.map((row) => ({ id: row.lead.id, qualified: row.score.qualified, score: row.score.score, blocked: row.score.blocked })),
    [],
  );
  const dup = rows.find((row) => row.lead.id === "L32");
  assert.equal(dup?.duplicate, true);
  assert.equal(dup?.score.blocked, "重复线索");
  assert.equal(dup?.host, rows.find((row) => row.lead.id === "L31")?.host);
  for (const id of ["L08", "L16", "L24"]) {
    const row = rows.find((item) => item.lead.id === id);
    assert.equal(row?.score.blocked, "竞争对手", id);
    assert.equal(row?.score.qualified, false);
  }
  const qualified = rows.filter((row) => row.score.qualified);
  assert.equal(qualified.length, 36);
  assert.ok(qualified.every((row) => (row.score.score ?? 0) >= 80));
});
