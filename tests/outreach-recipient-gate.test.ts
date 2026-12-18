import test from "node:test";
import assert from "node:assert/strict";
import { decideColdRecipient, isColdOutreach, recipientProofVerified, isRelevantProcurementRole } from "../lib/outreach-recipient";

const now = Date.parse("2026-12-17T12:00:00Z");
const addr = "casey@buyer.test";
const good = { address: addr, website: "https://buyer.test", hasContact: true, personProven: true, mailboxVerified: true, manuallyReviewed: false };
test("MX, an approval click, or a named mailbox cannot substitute for role and verification", () => {
  assert.equal(decideColdRecipient(good).autoEligible, true);
  assert.equal(decideColdRecipient({ ...good, mailboxVerified: false, manuallyReviewed: true }).code, "mailbox_unverified");
  assert.equal(decideColdRecipient({ ...good, personProven: false, manuallyReviewed: true }).code, "person_unproven");
  assert.equal(decideColdRecipient({ ...good, website: "https://another.test" }).code, "company_domain_mismatch");
});
test("even an explicitly researched department or shared mailbox is never bulk or auto eligible", () => {
  for (const address of ["procurement@buyer.test", "info@buyer.test", "buyertest@buyertest.test"]) {
    const result = decideColdRecipient({ ...good, address, website: address.endsWith("@buyertest.test") ? "buyertest.test" : "buyer.test", manuallyReviewed: true });
    assert.equal(result.autoEligible, false);
    assert.equal(result.manualEligible, true);
    assert.equal(decideColdRecipient({ ...good, address, website: address.endsWith("@buyertest.test") ? "buyertest.test" : "buyer.test" }).manualEligible, false);
  }
  assert.equal(decideColdRecipient({ ...good, address: "legal@buyer.test", manuallyReviewed: true }).code, "excluded");
});
test("verification TTL/address and relevant current role must be explicit", () => {
  const check = { version: "cold-recipient-v1", address: addr, checkedAt: now-1000, status: "valid" };
  assert.equal(recipientProofVerified(check, addr, now), true);
  assert.equal(recipientProofVerified(check, "another@buyer.test", now), false);
  assert.equal(recipientProofVerified({ ...check, status: "catch_all" }, addr, now), false);
  assert.equal(recipientProofVerified({ ...check, checkedAt: now-31*86400000 }, addr, now), false);
  assert.equal(isRelevantProcurementRole("Senior Category Buyer"), true);
  assert.equal(isRelevantProcurementRole("Former Category Buyer"), false);
  assert.equal(isRelevantProcurementRole("Customer Service Manager"), false);
});
test("direct generated cold mail and cold follow-ups cannot opt out via parentId", () => {
  assert.equal(isColdOutreach({ campaignId:"c", parentId:"p", idempotencyKey:"follow:p:1", followUpN:1 }), true);
  assert.equal(isColdOutreach({ parentId:"original", idempotencyKey:"reply:original" }), false);
  assert.equal(isColdOutreach({ idempotencyKey:"lead:c:casey@buyer.test" }), true);
  assert.equal(isColdOutreach({ origin:"manual" }), false);
});
