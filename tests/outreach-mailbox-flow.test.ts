import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { call, createTestMailbox, setupDb, teardownDb } from "./helpers";
import { generationFixture } from "./autopilot-fixture";
import { POST as emailPost } from "../app/api/emails/route";
import { POST as customerPost } from "../app/api/customers/route";
import { checkStoredRecipient } from "../lib/recipient-check";
import { mandatoryStoredBlock } from "../lib/send-gate";
import { sendEmailNow, smtpDelivery } from "../lib/mail";
import { enqueueEmail } from "../lib/mail-queue";
import { emailContactView, outreachContactBlock } from "../lib/email-contact-review";
import { GET as campaignGet } from "../app/api/autopilot/campaigns/[id]/route";

before(()=>{process.env.MAIL_SEND_MODE="redirect";process.env.MAIL_REDIRECT_TO="qa@redirect.test";return setupDb();});
after(teardownDb);
async function fixture(){
 const f=await generationFixture();const smtpId=await createTestMailbox(f.user,f.companyId);
 const created=await call(emailPost,"POST","/api/emails",{cookie:f.user.cookie,body:{action:"compose",companyId:f.companyId,smtpId,to:(await f.t.customers.get(f.leadId))!.email,subject:"Feeding range",text:"Dear team,\n\nWe supply feeding accessories."}});
 assert.equal(created.status,200);return {...f,smtpId,mailId:String(created.json.id)};
}

test("0108 已缓存的旧草稿仍须拦住隐私邮箱，人工质量覆盖和直接排队也不能绕过",async()=>{
 const f=await fixture();const to="privacypolicy@buyer.test";
 await f.t.emails.update(f.mailId,{to,recipientCheckedAddress:to});
 const mail=(await f.t.emails.get(f.mailId))!;
 assert.match(await checkStoredRecipient(f.t,mail),/不适合|用途/);
 const queued=await call(emailPost,"POST","/api/emails",{cookie:f.user.cookie,body:{action:"queue",id:mail.id,confirm:true,overrideQuality:true}});
 assert.equal(queued.status,422);
 await assert.rejects(enqueueEmail(f.user.id,mail,f.smtpId,"US",null,new Date(),"balanced",{manualApprovedAt:new Date()}),/不适合|用途/);
});

test("0108 旧队列即使已人工批准，仍在 SMTP 连接前挡住奖励邮箱",async ctx=>{
 const f=await fixture();const to="rewards@buyer.test";
 await f.t.emails.update(f.mailId,{to,status:"queued",recipientCheckedAddress:to,manualApprovedAt:new Date()});
 const open=ctx.mock.method(smtpDelivery,"open",async()=>{throw Error("不应建立 SMTP 连接");});
 await assert.rejects(sendEmailNow(f.user.id,f.mailId),/不适合|用途/);
 assert.equal(open.mock.callCount(),0);assert.equal((await f.t.emails.get(f.mailId))!.status,"draft");
});

test("0108 邮箱用途确认必须绑定当时地址并保存依据，不能确认已经换掉的地址",async()=>{
 const f=await fixture();const address="info@buyer.test";
 await f.t.customers.update(f.leadId,{email:address,emailConfidence:"verified",emailConfirmedAt:new Date()});
 const request=(body:Record<string,unknown>)=>call(customerPost,"POST","/api/customers",{cookie:f.user.cookie,body:{action:"confirm_email",id:f.leadId,...body}});
 assert.equal((await request({email:"old@buyer.test",reviewNote:"官网联系页确认可转交采购"})).status,409);
 assert.equal((await request({email:address})).status,422);
 assert.equal((await request({email:address,reviewNote:"官网联系页明确列为业务联系，可转交采购负责人",sourceUrl:"https://buyer.test/contact"})).status,200);
 const sources=await f.t.leadSources.list();assert.ok(sources.some(s=>s.channel==="email_review"&&s.evidence.includes(address)));
 const mail=(await f.t.emails.get(f.mailId))!;
 assert.equal(await outreachContactBlock(f.t,{...mail,to:address,campaignId:f.campaignId}),null);
 assert.match((await mandatoryStoredBlock(f.t,{...mail,to:address,campaignId:f.campaignId}))||"",/精准开发收件未核对/);
 await f.t.customers.update(f.leadId,{email:"support@buyer.test",emailConfirmedAt:new Date()});
 assert.match((await mandatoryStoredBlock(f.t,{...mail,to:"support@buyer.test",campaignId:f.campaignId}))||"",/确认|用途|精准开发收件未核对/);
});

test("0108 真正的往来回复不受冷开发用途排除影响",async()=>{
 const f=await fixture();const mail=(await f.t.emails.get(f.mailId))!;
 assert.equal(await checkStoredRecipient(f.t,{...mail,to:"legal@buyer.test",recipientCheckedAddress:"legal@buyer.test",parentId:"received-message"}),"");
 assert.equal(await outreachContactBlock(f.t,{...mail,to:"legal@buyer.test",campaignId:f.campaignId,parentId:"received-message"}),null);
});

test("0108 来源和核验只展示对应地址的证据，人工确认不会伪装成邮箱验证",async()=>{
 const f=await fixture();const old="info@buyer.test",next="support@buyer.test";
 await f.t.customers.update(f.leadId,{email:old,emailConfidence:"public_found",emailProvider:"website"});
 const confirmed=await call(customerPost,"POST","/api/customers",{cookie:f.user.cookie,body:{action:"confirm_email",id:f.leadId,email:old,reviewNote:"官网联系页列出该邮箱，可转交采购合作请求",sourceUrl:"https://buyer.test/contact"}});
 assert.equal(confirmed.status,200);
 const lead=(await f.t.customers.get(f.leadId))!;const sources=await f.t.leadSources.list();
 const before=emailContactView(lead,old,sources);
 assert.equal(before.reviewed,true);assert.deepEqual(before.sourceUrls,["https://buyer.test/contact"]);
 assert.match(before.verification,/未配置逐地址独立核验/);assert.equal(lead.emailConfidence,"public_found");
 const changed=emailContactView({...lead,email:next,emailConfirmedAt:new Date()},next,sources);
 assert.equal(changed.reviewed,false);assert.equal(changed.needsReview,true);assert.deepEqual(changed.sourceUrls,[]);
 const stale=emailContactView(lead,next,sources);assert.equal(stale.provider,"来源未记录");assert.match(stale.verification,/未配置逐地址独立核验/);
 assert.doesNotThrow(()=>emailContactView(lead,old,[{channel:"email_review",sourceUrl:"",evidence:"null"}]));
 // 详情接口必须显示草稿的真实收件人，不能借用后来换掉的客户邮箱的验证结果。
 const {draftPersonalized}=await import("../lib/autopilot/pipeline");
 const {mockEmailFromMessages}=await import("../scripts/mock-email.mjs");
 process.env.LEAD_ENRICH="off";
 const draft=await draftPersonalized(f.user.id,f.leadId,f.campaignId,"autopilot",async messages=>JSON.stringify(mockEmailFromMessages(messages)));
 assert.ok(draft?.id);
 await f.t.customers.update(f.leadId,{email:next,emailConfidence:"verified"});
 const detail=await call(campaignGet,"GET","/api/autopilot/campaigns/"+f.campaignId,{cookie:f.user.cookie,params:{id:f.campaignId}});
 const row=(detail.json.detail as {leads:{id:string;mail:{to:string;emailContact:{address:string;verification:string}}}[]}).leads.find(l=>l.id===f.leadId)!;
 assert.equal(row.mail.to,old);assert.equal(row.mail.emailContact.address,old);assert.match(row.mail.emailContact.verification,/未配置逐地址独立核验/);
});
