import assert from "node:assert/strict";
import { test } from "node:test";
import { rankBuyerContactCandidates } from "../lib/buyer-contact-candidates";
import { COLD_RECIPIENT_VERSION, recipientProofTimestamp, recipientVerificationView } from "../lib/outreach-recipient";

const lead = { website: "https://www.harbor.test", companyName: "Harbor Pet LLC", buyerType: "retail chain" };
test("rank only current buyer roles and independently preserve exact candidate/address pairing", () => {
  const ranked = rankBuyerContactCandidates([
    { name: "Anna Lee", title: "Founder", company: "Harbor Pet LLC", source: "https://harbor.test/about", email: "anna@harbor.test" },
    { name: "Emma Brooks", title: "Category Buyer", company: "Harbor Pet Inc", source: "https://harbor.test/team", email: "emma@harbor.test" },
    { name: "Ben Fox", title: "Former Head of Purchasing", company: "Harbor Pet", source: "https://harbor.test/team", email: "ben@harbor.test" },
    { name: "Mika Lane", title: "Category Buyer", company: "Another Company", source: "https://www.linkedin.com/in/mika-lane", email: "mika@harbor.test" },
    { name: "Unknown Actor", title: "Procurement", source: "https://harbor.test.lookalike.test/staff", email: "unknown@harbor.test" },
  ], lead);
  assert.deepEqual(ranked.map((c) => c.name), ["Emma Brooks", "Anna Lee"]);
  assert.equal(ranked[0]?.email, "emma@harbor.test");
});
test("rejects guessed, shared, mismatched and unrelated addresses without inventing another pairing", () => {
  const ranked = rankBuyerContactCandidates([
    { name: "Emma Brooks", title: "Category Buyer", source: "https://harbor.test/team", email: "info@harbor.test" },
    { name: "Anna Lee", title: "Purchasing Manager", source: "https://harbor.test/team", email: "brianna.smith@harbor.test" },
    { name: "Judy Xu", title: "Procurement Manager", source: "https://www.linkedin.com/in/judy-xu", company: "Harbor Pet", email: "judy@harbor.test", emailStatus: "guessed" },
    { name: "Eva Clark", title: "Buyer", source: "https://harbor.test/team", email: "eva@gmail.com" },
  ], lead);
  assert.equal(ranked.length, 4);
  assert.ok(ranked.every(c => c.email === ""));
  assert.deepEqual(new Set(ranked.map(c => c.addressStatus)), new Set(["held_shared","held_name_mismatch","held_guess","held_domain_mismatch"]));
});
test("dedupes profile/source duplicates but never transfers an address between people", () => {
  const ranked = rankBuyerContactCandidates([
    { name: "Emma Brooks", title: "Buyer", source: "https://harbor.test/team" },
    { name: "Emma Brooks", title: "Buyer", source: "https://harbor.test/people/emma", email: "emma@harbor.test" },
    { name: "Anna Lee", title: "Buyer", source: "https://harbor.test/people/anna", email: "anna@harbor.test" },
  ], lead);
  assert.equal(ranked.length, 2);
  assert.equal(ranked.find(c => c.name === "Emma Brooks")?.email, "emma@harbor.test");
  assert.equal(ranked.find(c => c.name === "Anna Lee")?.email, "anna@harbor.test");
});


test("newest exact-address verifier proof wins regardless of numeric or ISO timestamp", () => {
  const now = Date.parse("2026-12-17T15:30:00Z");
  const address = "emma@harbor.test";
  const row = (status: string, checkedAt: number | string, selected = address) => ({ channel: "recipient_verify", sourceUrl: "",
    evidence: JSON.stringify({ status, checkedAt, address: selected, version: COLD_RECIPIENT_VERSION, method: "configured_provider" }) });
  assert.equal(recipientProofTimestamp(String(now)), now);
  assert.equal(recipientProofTimestamp("2026-12-17T23:30:00+08:00"), now);
  assert.ok(Number.isNaN(recipientProofTimestamp("2026-12-17T15:30:00")));
  assert.equal(recipientVerificationView(address, [
    row("valid", now - 50_000), row("catch_all", new Date(now - 10_000).toISOString()), row("valid", now, "anna@harbor.test"),
  ], true, now).status, "catch_all");
  assert.equal(recipientVerificationView(address, [row("valid", now - 31 * 86_400_000)], true, now).fresh, false);
});
