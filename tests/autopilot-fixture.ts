import assert from "node:assert/strict";
import { createUser, createTestBrand, call } from "./helpers";
import { tenant } from "../lib/tenancy";
import { POST as createCustomer } from "../app/api/customers/route";
import { POST as createCampaign } from "../app/api/autopilot/campaigns/route";
import { applyCampaignAction } from "../lib/autopilot/actions";

export async function generationFixture() {
  const user = await createUser(1000);
  const t = tenant(user.id);
  const companyId = await createTestBrand(user);
  await t.companies.update(companyId, { name: "Hemu", product: "hotel linen", advantage: "short hotel runs" });
  const lead = await call(createCustomer, "POST", "/api/customers", { cookie: user.cookie, body: {
    action: "create", companyName: "Palace Hotel Supply", email: `buyer@palace-${crypto.randomUUID().slice(0, 8)}.test`, country: "US",
    notes: "luxury hotel linen rooms for a documented palace purchasing program", companyId,
  } });
  assert.equal(lead.status, 200);
  const leadId = String((lead.json.customer as { id: string }).id);
  const campaign = await call(createCampaign, "POST", "/api/autopilot/campaigns", { cookie: user.cookie, body: {
    countries: ["US"], buyerTypes: ["hotel"], keywords: "hotel linen", budgetMode: "qualified_leads", budgetValue: 1,
    companyId, autonomy: "draft", scoreThreshold: 0,
  } });
  assert.equal(campaign.status, 200, JSON.stringify(campaign.json));
  const campaignId = String(campaign.json.id);
  await applyCampaignAction(t, user.id, campaignId, "start");
  return { user, t, companyId, leadId, campaignId };
}
