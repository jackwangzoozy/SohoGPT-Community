import {tenant} from "../lib/tenancy";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { POST as customerPost } from "../app/api/customers/route";
import { call, type TestUser } from "./helpers";

/** Mint isolated synthetic proof via public business handlers; never call a real verifier. */
export async function seedVerifiedContact(ctx: TestContext, user: TestUser, email: string, customerId?: string) {
  const domain = email.split("@").at(-1);
  assert.ok(domain?.endsWith(".test"));
  const companyName = "Harbor Buyer";
  const website = "https://" + domain;
  const contactName = "Casey Buyer";
  const request = (body: Record<string, unknown>) => call(customerPost, "POST", "/api/customers", { cookie: user.cookie, body });
  let id = customerId;
  if (id) {
    // Preserve existing business facts, stage and campaign association.
    await tenant(user.id).customers.update(id, { website, contactName, email });
  } else {
    const record = await request({ action: "create", companyName, website, contactName, email });
    assert.equal(record.status, 200, JSON.stringify(record.json));
    id = (record.json.customer as { id: string }).id;
  }
  const recorded = await request({ action: "confirm_email", id, email, recordColdEvidence: true,
    contactRole: "Category Buyer", reviewNote: "测试官网有实名负责人以及允许联系的采购邮箱", sourceUrl: website + "/contact" });
  assert.equal(recorded.status, 200, JSON.stringify(recorded.json));
  const previous = process.env.EMAIL_VERIFY_URL;
  process.env.EMAIL_VERIFY_URL = "https://synthetic-verifier.invalid/check";
  ctx.after(() => { if (previous === undefined) delete process.env.EMAIL_VERIFY_URL; else process.env.EMAIL_VERIFY_URL = previous; });
  const originalFetch=globalThis.fetch;
  ctx.mock.method(globalThis, "fetch", async (url: Parameters<typeof fetch>[0],init?:RequestInit) => {
    if(url !== "https://synthetic-verifier.invalid/check") return originalFetch(url,init);
    return Response.json({ status: "valid" });
  });
  {
    const checked = await request({ action: "verify_email_recipient", id, email });
    assert.equal(checked.status, 200, JSON.stringify(checked.json));
  }
  return id;
}
