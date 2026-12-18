import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, createTestBrand, createUser, setupDb, teardownDb } from "./helpers";
import { tenant } from "../lib/tenancy";
import { GET as list, POST as create } from "../app/api/autopilot/campaigns/route";
import { GET as detail } from "../app/api/autopilot/campaigns/[id]/route";
import { POST as createLead } from "../app/api/customers/route";
import { POST as compose } from "../app/api/emails/route";

before(setupDb);
after(teardownDb);

test("autopilot list and detail use the same attributed first-recipient result and isolate customer cards", async () => {
  const u = await createUser(), t = tenant(u.id);
  const companyId = await createTestBrand(u);
  const draft = await call(create, "POST", "/api/autopilot/campaigns", { cookie: u.cookie, body: {
    companyId, countries: ["美国"], buyerTypes: ["零售商"], product: "Water fountains", autonomy: "draft",
  }});
  assert.equal(draft.status, 200, JSON.stringify(draft.json));
  const id = String(draft.json.id);
  const address = "ella@fixture-retailer.test";
  const lead = await call(createLead, "POST", "/api/customers", { cookie: u.cookie, body: {
    action: "create", companyName: "Fixture Retailer", contactName: "Ella Example", email: address, website: "https://fixture-retailer.test", companyId,
  }});
  assert.equal(lead.status, 200, JSON.stringify(lead.json));
  const customerId = (lead.json.customer as { id: string }).id;
  const created = await call(compose, "POST", "/api/emails", { cookie: u.cookie, body: {
    action: "compose", companyId, to: address, subject: "A test subject", text: "Hello Ella, is a spec sheet useful?",
  }});
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const mailId = String(created.json.id);
  await t.emails.update(mailId, { campaignId: id, status: "sent", messageId: "<campaign-fixture@sender.test>" });
  await t.campaignJobs.insert({ id: crypto.randomUUID(), campaignId: id, customerId, qualified: true, status: "drafted", emailId: mailId, createdAt: new Date() });
  // Simulate the result of isolated inbound ingestion, without logging into a mailbox.
  await t.emails.insert({ id: crypto.randomUUID(), companyId, to: "sender@fixture.test", from: "purchasing@fixture-retailer.test",
    status: "received", parentId: mailId, subject: "Re: A test subject", replyIntent: "询价", replyProcessedAt: new Date(),
    messageId: "<fixture-reply@buyer.test>", createdAt: new Date() });
  const runId = crypto.randomUUID();
  await t.actorRuns.insert({ id: runId, actorId: "qa/relevant", channel: "content", origin: "autopilot", actualUsd: 0.2, createdAt: new Date() });
  await t.actorRuns.insert({ id: crypto.randomUUID(), actorId: "qa/other", channel: "content", origin: "autopilot", actualUsd: 0.9, createdAt: new Date() });
  await t.campaignEvents.insert({ id: crypto.randomUUID(), campaignId: id, type: "prospect_started", payload: JSON.stringify({ runId }), createdAt: new Date() });
  const a = await call(list, "GET", "/api/autopilot/campaigns", { cookie: u.cookie });
  const b = await call(detail, "GET", "/api/autopilot/campaigns/" + id, { cookie: u.cookie, params: { id } });
  assert.equal(b.status, 200, JSON.stringify(b.json));
  const summary = (a.json.campaigns as { summary: { outcome: unknown; replied: number } }[])[0]!.summary;
  const view = b.json.detail as { outcome: unknown; reviewFunnel: { named: number; reviewReady: number };
    leads: { review: { evidenceReady: boolean; autoContact: boolean } }[]; collectors: { runs: number; totalUsd: number } };
  assert.deepEqual(view.outcome, { accepted: 1, unknown: 0, human: 1, positive: 1, bounceMarked: 0 });
  assert.deepEqual(summary.outcome, view.outcome);
  assert.equal(summary.replied, 1);
  assert.equal(view.collectors.runs, 1);
  assert.equal(view.collectors.totalUsd, 0.2);
  assert.equal(view.reviewFunnel.named, 1);
  assert.equal(view.reviewFunnel.reviewReady, 0);
  assert.equal(view.leads[0]!.review.autoContact, false);
  const stranger = await createUser();
  assert.equal((await call(detail, "GET", "/api/autopilot/campaigns/" + id, {
    cookie: stranger.cookie, params: { id },
  })).status, 404);
});
