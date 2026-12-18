import assert from "node:assert/strict";
import {before,after,test} from "node:test";
import {setupDb,teardownDb} from "./helpers";
import {generationFixture} from "./autopilot-fixture";
import {draftPersonalized} from "../lib/autopilot/pipeline";
import {mockEmailFromMessages} from "../scripts/mock-email.mjs";
import {prepareDraftRewrite,commitDraftRewrite} from "../lib/rewrite-outreach";
import {STYLE_VERSION} from "../lib/write-email";

before(()=>{process.env.MAIL_SEND_MODE="redirect";process.env.LEAD_ENRICH="off";return setupDb();});
after(teardownDb);
const complete=async (messages: Parameters<typeof mockEmailFromMessages>[0])=>JSON.stringify(mockEmailFromMessages(messages));
async function fixture(){
  const f=await generationFixture();
  const saved=await draftPersonalized(f.user.id,f.leadId,f.campaignId,"autopilot",complete);
  assert.ok(saved?.id);
  return {...f,emailId:saved.id};
}
test("已有草稿按当前通用标准原位重写，保留品牌任务和收费记录、不排队",async()=>{
  const f=await fixture();const old=(await f.t.emails.get(f.emailId))!;
  const credits=(await f.t.me())!.credits;
  await f.t.emails.update(f.emailId,{styleVersion:"v2"});
  const proposal=await prepareDraftRewrite(f.user.id,f.emailId,complete);
  assert.equal((await f.t.emails.get(f.emailId))!.styleVersion,"v2","生成提案不写业务库");
  await commitDraftRewrite(proposal);
  const now=(await f.t.emails.get(f.emailId))!;
  assert.equal(now.id,old.id);assert.equal(now.companyId,old.companyId);assert.equal(now.campaignId,old.campaignId);
  assert.equal(now.status,"draft");assert.equal(now.scheduledAt,null);assert.equal(now.manualApprovedAt,null);
  assert.equal(now.styleVersion,STYLE_VERSION);assert.ok(now.qualityScore!>=80);
  assert.equal((await f.t.me())!.credits,credits);assert.equal((await f.t.emails.list()).length,1);
});
test("草稿在生成期间被编辑或确认时，不覆盖新内容与确认",async()=>{
  const f=await fixture();const proposal=await prepareDraftRewrite(f.user.id,f.emailId,complete);
  await f.t.emails.update(f.emailId,{text:"User edited after generation"});
  await assert.rejects(commitDraftRewrite(proposal),/已变化/);
  assert.equal((await f.t.emails.get(f.emailId))!.text,"User edited after generation");
});
test("已排队与生成失败时保留原信，不自动撤销正常确认",async()=>{
  const f=await fixture();await f.t.emails.update(f.emailId,{status:"queued",scheduledAt:new Date()});
  await assert.rejects(prepareDraftRewrite(f.user.id,f.emailId,complete),/草稿/);
  await f.t.emails.update(f.emailId,{status:"draft",scheduledAt:null});
  const old=(await f.t.emails.get(f.emailId))!.text;
  await assert.rejects(prepareDraftRewrite(f.user.id,f.emailId,async()=>{throw new Error("offline");}));
  assert.equal((await f.t.emails.get(f.emailId))!.text,old);
});
