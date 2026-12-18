import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { call, createUser, createTestBrand, createTestMailbox, setupDb, teardownDb } from "./helpers";
import { tenant } from "../lib/tenancy";
import { POST } from "../app/api/emails/route";
import { plannedSendAt } from "../lib/send-gate";
import { enqueueEmail, recoverQueuedDeliveries } from "../lib/mail-queue";
import { spacedSendAt } from "../lib/mail-pacing";

before(() => { process.env.MAIL_SEND_MODE = "redirect"; return setupDb(); });
after(teardownDb);
async function fixture() {
  const user = await createUser();
  const companyId = await createTestBrand(user, "Sales Team");
  const smtpId = await createTestMailbox(user, companyId);
  const t = tenant(user.id);
  const mails = [];
  for (let i=0;i<3;i++) {
    const created = await call(POST, "POST", "/api/emails", { cookie:user.cookie, body: {
      action:"compose",companyId,smtpId,to:`buyer${i}@schedule.test`,subject:"Product range",text:"Hello team",
    }});
    assert.equal(created.status,200);
    mails.push(String(created.json.id));
  }
  return {user,t,smtpId,mails};
}

test("第一封也随机错开：工作窗口内最早两分钟后安排",async ctx=>{
  const f=await fixture();
  ctx.mock.method(Math,"random",()=>0);
  const now=new Date("2026-11-19T10:00:00Z");
  const at=await plannedSendAt(f.user.id,f.smtpId,"GB",undefined,now,"balanced");
  assert.equal(at.getTime()-now.getTime(),120_000);
});

test("草稿箱并发确认与托管共用排队，开窗第一封错开且同邮箱不重叠",async ctx=>{
  const f=await fixture();
  ctx.mock.timers.enable({apis:["Date"],now:Date.parse("2026-11-19T01:00:00Z")});
  ctx.mock.method(Math,"random",()=>0);
  const results=await Promise.all(f.mails.slice(0,2).map(id=>call(POST,"POST","/api/emails",{cookie:f.user.cookie,body:{action:"queue",id,confirm:true,localTime:true,overrideQuality:true}})));
  for(const result of results)assert.equal(result.status,200,JSON.stringify(result.json));
  const times=(await Promise.all(f.mails.slice(0,2).map(id=>f.t.emails.get(id)))).map(m=>m!.scheduledAt!.getTime()).sort();
  assert.equal(new Date(times[0]).toISOString(),"2026-11-19T09:32:00.000Z");
  assert.equal(times[1]-times[0],120_000);
  const last=await plannedSendAt(f.user.id,f.smtpId,"",undefined,new Date(),"balanced");
  assert.equal(last.getTime()-times[1],120_000);
});

test("关窗仍旧顺延，但周末不再顺延，最大间隔十五分钟",()=>{
  // 伦敦周五 16:29 已过 16:30 前的最后一刻（+15 分钟就出窗），顺延到次日 09:30；周六照发，所以是 11-21
  const at=spacedSendAt("GB",new Date("2026-11-20T16:29:00Z"),"balanced",{},()=>0.9999999);
  assert.equal(at.toISOString(),"2026-11-21T09:45:00.000Z");
  assert.equal(spacedSendAt("GB",new Date("2026-11-19T10:00:00Z"),"balanced",{},()=>0.9999999).toISOString(),"2026-11-19T10:15:00.000Z");
});

test("重启只重排过期队列；同邮箱错开、普通轮询不重抽、未来计划及 unknown 保留",async ctx=>{
  const f=await fixture();
  const now=new Date("2026-11-19T07:00:00Z");
  ctx.mock.method(Math,"random",()=>0);
  for(const id of f.mails.slice(0,2))await f.t.emails.update(id,{status:"queued",scheduledAt:new Date("2026-11-18T10:00:00Z")});
  const future=new Date("2026-11-20T11:00:00Z");
  await f.t.emails.update(f.mails[2],{status:"queued",scheduledAt:future});
  assert.equal(await recoverQueuedDeliveries(now,true),2);
  const first=await f.t.emails.get(f.mails[0]);
  const second=await f.t.emails.get(f.mails[1]);
  assert.ok(first!.scheduledAt!>now);
  assert.equal(Math.abs(second!.scheduledAt!.getTime()-first!.scheduledAt!.getTime()),120_000);
  assert.equal((await f.t.emails.get(f.mails[2]))!.scheduledAt!.getTime(),future.getTime());
  ctx.mock.method(Math,"random",()=>{throw new Error("正常轮询不应再抽随机数");});
  assert.equal(await recoverQueuedDeliveries(now,true),0);
  assert.equal((await f.t.emails.get(f.mails[0]))!.scheduledAt!.getTime(),first!.scheduledAt!.getTime());
});

test("同一封重复确认不能二次占用时间，改过的内容不能被旧确认排发",async()=>{
  const f=await fixture();
  const mail=(await f.t.emails.get(f.mails[0]))!;
  const args=[f.user.id,mail,f.smtpId,"GB",undefined,new Date("2026-11-19T10:00:00Z"),"balanced"] as const;
  const results=await Promise.allSettled([enqueueEmail(...args),enqueueEmail(...args)]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  const old=(await f.t.emails.get(f.mails[1]))!;
  await f.t.emails.update(old.id,{subject:"Edited"});
  await assert.rejects(enqueueEmail(f.user.id,old,f.smtpId,"GB",undefined,new Date(),"balanced"),/已变更/);
  assert.equal((await f.t.emails.get(old.id))!.status,"draft");
});
