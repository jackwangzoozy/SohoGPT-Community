import assert from "node:assert/strict";
import { test } from "node:test";
import { linkedReplyOutbound, threadMessageIds } from "../lib/reply-attribution";

const now = new Date("2026-12-17T12:00:00Z");
const outbound = {
  id: "out",
  messageId: "<send-id@sender.test>",
  to: "info@buyer.test",
  companyId: "brand",
  smtpId: "smtp",
  status: "sent",
  from: "",
  parentId: "",
  sentAt: new Date("2026-12-10T12:00:00Z"),
};
const inbound = {
  sender: "vendors@buyer.test",
  accountIds: ["smtp"],
  companyIds: ["brand"],
  receivedAt: now,
  ids: ["send-id@sender.test"],
};

test("extracts bounded RFC IDs, puts direct reply first and discards unrelated text", () => {
  assert.deepEqual(threadMessageIds("noise <direct@sender.test>", ["<older@sender.test> <direct@sender.test>", "garbage"]), ["direct@sender.test", "older@sender.test"]);
  assert.deepEqual(threadMessageIds("<has spaces@host>", undefined), []);
});

test("links a same-domain alias only with a true header and matching outbound identity", () => {
  assert.equal(linkedReplyOutbound(inbound, [outbound])?.id, "out");
  assert.equal(linkedReplyOutbound({ ...inbound, ids: [] }, [outbound]), null);
  assert.equal(linkedReplyOutbound({ ...inbound, sender: "vendors@other.test" }, [outbound]), null);
  assert.equal(linkedReplyOutbound({ ...inbound, accountIds: ["different"] }, [outbound]), null);
  assert.equal(linkedReplyOutbound({ ...inbound, companyIds: ["different"] }, [outbound]), null);
  assert.equal(linkedReplyOutbound(inbound, [{ ...outbound, status: "unknown" }]), null);
  assert.equal(linkedReplyOutbound(inbound, [{ ...outbound, sentAt: new Date("2020-01-01Z") }]), null);
});

test("blocks common shared-provider aliases and conflicting cross-customer References", () => {
  assert.equal(linkedReplyOutbound({ ...inbound, sender: "b@gmail.com" }, [{ ...outbound, to: "a@gmail.com" }]), null);
  assert.equal(linkedReplyOutbound({ ...inbound, ids: [...inbound.ids, "older@sender.test"] }, [
    outbound,
    { ...outbound, id: "other", messageId: "<older@sender.test>", to: "other@buyer.test" },
  ]), null);
  assert.equal(linkedReplyOutbound(inbound, [{ ...outbound, id: "followup", parentId: "out" }])?.id, "followup");
});
