import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { setupDb, teardownDb, createUser, createTestBrand, createTestMailbox, call } from "./helpers";
import { tenant } from "../lib/tenancy";
import { mailboxLimit } from "../lib/mail-safety";
import { POST } from "../app/api/settings/route";
import { warmupFormValues } from "../lib/warmup-form";
before(setupDb);after(teardownDb);
test("填70并打开开关，一次保存后刷新仍是70；关闭后恢复预热第 1 天的 7 封",async()=>{
 const u=await createUser(),t=tenant(u.id),company=await createTestBrand(u),box=await createTestMailbox(u,company);
 await t.smtpAccounts.update(box,{dailyLimit:100});
 const previous=process.env.ADMIN_EMAILS;process.env.ADMIN_EMAILS=u.email;
 try {
 const form=new FormData();form.set("skipWarmup","on");form.set("overrideDailyLimit","70");
 const r=await call(POST,"POST","/api/settings",{cookie:u.cookie,body:warmupFormValues(box,form)});assert.equal(r.status,200);
 const saved=(await t.smtpAccounts.get(box))!;assert.equal(saved.skipWarmup,true);assert.equal(saved.overrideDailyLimit,70);assert.equal(mailboxLimit(saved,new Date(),"Asia/Shanghai").effectiveLimit,70);
 form.delete("skipWarmup");assert.equal((await call(POST,"POST","/api/settings",{cookie:u.cookie,body:warmupFormValues(box,form)})).status,200);
 assert.equal(mailboxLimit((await t.smtpAccounts.get(box))!,new Date(),"Asia/Shanghai").effectiveLimit,7);
 }finally{if(previous===undefined)delete process.env.ADMIN_EMAILS;else process.env.ADMIN_EMAILS=previous;}
});
test("每个邮箱表单保留自己的数字，不借用另一邮箱的值",()=>{
 const first=new FormData(),second=new FormData();first.set("overrideDailyLimit","70");first.set("skipWarmup","on");second.set("overrideDailyLimit","20");
 assert.deepEqual(warmupFormValues("lark",first),{action:"smtp.warmup",id:"lark",skipWarmup:true,overrideDailyLimit:70});
 assert.deepEqual(warmupFormValues("163",second),{action:"smtp.warmup",id:"163",skipWarmup:false,overrideDailyLimit:20});
});
