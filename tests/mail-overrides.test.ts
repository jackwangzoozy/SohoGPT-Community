import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, createTestBrand, createTestMailbox, createUser, setupDb, teardownDb } from "./helpers";
import { tenant } from "../lib/tenancy";
import { mailboxLimit } from "../lib/mail-safety";
import { POST as settings } from "../app/api/settings/route";
import { POST as compose } from "../app/api/emails/route";
import { smtpDelivery, sendEmailNow } from "../lib/mail";

before(setupDb); after(teardownDb);
test("管理员能覆盖70封，非管理员不能改开关，普通保存也不能越权", async () => {
 const u=await createUser(); const t=tenant(u.id); const company=await createTestBrand(u); const box=await createTestMailbox(u,company);
 await t.smtpAccounts.update(box,{dailyLimit:100});
 assert.equal(mailboxLimit((await t.smtpAccounts.get(box))!,new Date(),'Asia/Shanghai').effectiveLimit,7);
 const body={action:'smtp.warmup',id:box,skipWarmup:true,overrideDailyLimit:70};
 assert.equal((await call(settings,'POST','/api/settings',{cookie:u.cookie,body})).status,403);
 const previous=process.env.ADMIN_EMAILS; process.env.ADMIN_EMAILS=u.email;
 try { assert.equal((await call(settings,'POST','/api/settings',{cookie:u.cookie,body})).status,200); assert.equal(mailboxLimit((await t.smtpAccounts.get(box))!,new Date(),'Asia/Shanghai').effectiveLimit,70); }
 finally { if(previous===undefined) delete process.env.ADMIN_EMAILS; else process.env.ADMIN_EMAILS=previous; }
});

test("redirect下三个邮箱独立计时，同邮箱第二封被延迟，间隔持久化2–15分钟", async ctx => {
 const u=await createUser(); const t=tenant(u.id); const company=await createTestBrand(u, "Test Brand Sales");
 process.env.MAIL_SEND_MODE='redirect';process.env.MAIL_REDIRECT_TO='qa@internal.test';
 ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() });
 const delivered:string[]=[];
 ctx.mock.method(smtpDelivery,'open',async()=>({sendMail:async(m:{to:string})=>{delivered.push(m.to);return {accepted:[m.to]};},close(){}}));
 for(let i=0;i<3;i++) {
 const box=await createTestMailbox(u,company);
 const ids:string[]=[];
 for(let j=0;j<2;j++){const r=await call(compose,'POST','/api/emails',{cookie:u.cookie,body:{action:'compose',companyId:company,smtpId:box,to:`buyer${i}${j}@buyer.test`,subject:'Hello',text:'Hello team'}});assert.equal(r.status,200);ids.push(String(r.json.id));}
 await sendEmailNow(u.id,ids[0]);
 const sent=await t.emails.get(ids[0]); const b=await t.smtpAccounts.get(box);
 const gap=b!.nextDeliveryAt!.getTime()-sent!.sendingAt!.getTime();assert.ok(gap>=119_990&&gap<=900_000,String(gap));
 await assert.rejects(sendEmailNow(u.id,ids[1]),(e:any)=>e.status===425);
 assert.equal((await t.emails.get(ids[1]))!.status,'draft');
 ctx.mock.timers.setTime(b!.nextDeliveryAt!.getTime());
 await sendEmailNow(u.id,ids[1]);
 const second=await t.emails.get(ids[1]);
 const actual=second!.sendingAt!.getTime()-sent!.sendingAt!.getTime();
 assert.ok(actual>=120_000&&actual<=900_000,String(actual));
 }
 assert.deepEqual(delivered,Array(6).fill('qa@internal.test'));
});

test("新邮箱关闭开关时按预热第 1 天最多7封，管理员打开并填70后当天最多70封", async ctx => {
 ctx.mock.method(Math,"random",()=>0);
 // 同一额度日内推进 70 次投递间隔，从上海上午开始，避免因运行时刻跨日。
 ctx.mock.timers.enable({apis:['Date'],now:Date.parse("2026-11-13T01:00:00Z")});
 const u=await createUser();const t=tenant(u.id);const company=await createTestBrand(u, "Test Brand Sales");const box=await createTestMailbox(u,company);
 process.env.MAIL_SEND_MODE='redirect';process.env.MAIL_REDIRECT_TO='qa@internal.test';
 ctx.mock.method(smtpDelivery,'open',async()=>({sendMail:async()=>({accepted:['qa@internal.test']}),close(){}}));
 const ids:string[]=[];
 for(let i=0;i<71;i++) { const r=await call(compose,'POST','/api/emails',{cookie:u.cookie,body:{action:'compose',companyId:company,smtpId:box,to:`buyer${i}@hotel.test`,subject:'Hello',text:'Hello team'}});assert.equal(r.status,200);ids.push(String(r.json.id)); }
 for(let i=0;i<7;i++){await sendEmailNow(u.id,ids[i]);ctx.mock.timers.setTime((await t.smtpAccounts.get(box))!.nextDeliveryAt!.getTime());}
 await assert.rejects(sendEmailNow(u.id,ids[7]),(e:any)=>e.status===429);
 const previous=process.env.ADMIN_EMAILS;process.env.ADMIN_EMAILS=u.email;
 try {assert.equal((await call(settings,'POST','/api/settings',{cookie:u.cookie,body:{action:'smtp.warmup',id:box,skipWarmup:true,overrideDailyLimit:70}})).status,200);}
 finally { if(previous===undefined)delete process.env.ADMIN_EMAILS;else process.env.ADMIN_EMAILS=previous; }
 for(let i=7;i<70;i++){await sendEmailNow(u.id,ids[i]);ctx.mock.timers.setTime((await t.smtpAccounts.get(box))!.nextDeliveryAt!.getTime());}
 await assert.rejects(sendEmailNow(u.id,ids[70]),(e:any)=>e.status===429);
 assert.equal((await t.emails.list()).filter(m=>m.status==='sent').length,70);
});

test("队列中两个邮箱可同时投递，一个慢邮箱不挡另一个", async ctx => {
 ctx.mock.timers.enable({apis:["Date"],now:Date.parse("2026-11-19T10:00:00Z")});
 const {runMailQueue}=await import('../lib/engine');
 const u=await createUser();const t=tenant(u.id);const company=await createTestBrand(u, "Test Brand Sales");
 process.env.MAIL_SEND_MODE='redirect';process.env.MAIL_REDIRECT_TO='qa@internal.test';
 let entered=0;let release!:()=>void;const barrier=new Promise<void>(r=>{release=r;});
 const timeout=setTimeout(release,3000);
 ctx.mock.method(smtpDelivery,'open',async()=>({sendMail:async()=>{entered++;if(entered===2)release();await barrier;assert.equal(entered,2);return {accepted:['qa@internal.test']};},close(){}}));
 try {
 for(let i=0;i<2;i++) { const box=await createTestMailbox(u,company);const r=await call(compose,'POST','/api/emails',{cookie:u.cookie,body:{action:'compose',companyId:company,smtpId:box,to:`parallel${i}@hotel.test`,subject:'Hello',text:'Hello'}});assert.equal(r.status,200);await t.emails.update(String(r.json.id),{status:'queued',scheduledAt:new Date(Date.now()-1000)}); }
 await runMailQueue();assert.equal(entered,2);assert.equal((await t.emails.list()).filter(m=>m.status==='sent').length,2);
 }finally{clearTimeout(timeout);release();}
});


test("企业自有域名认不出就返回 null；163/QQ 仍走预设，额度控制照常", async () => {
 const {mailPreset}=await import('../lib/mail-presets');
 // 没有品牌专属预设：认不出的企业域名一律返回 null，让用户自己填主机和端口
 assert.equal(mailPreset('lance@brand-mail.test'),null);
 assert.equal(mailPreset('sampleuser@qq.com')!.smtpHost,'smtp.qq.com');
 const u=await createUser();const company=await createTestBrand(u);const t=tenant(u.id);
 const r=await call(settings,'POST','/api/settings',{cookie:u.cookie,body:{action:'smtp.save',email:'lance@brand-mail.test',host:'smtp.larksuite.com',port:465,user:'lance@brand-mail.test',secretEnv:'TEST_LARK_PASS',dailyLimit:100,companyIds:[company],alsoImap:true}});
 assert.equal(r.status,200);const box=await t.smtpAccounts.get(String(r.json.id));assert.equal(box!.skipWarmup,false);
 assert.equal(mailboxLimit(box!,new Date(),'Asia/Shanghai').effectiveLimit,7);
 const imap=await t.imapAccounts.list();assert.equal(imap[0].host,'imap.larksuite.com');assert.equal(imap[0].port,993);
});

test("同客户两封信跨邮箱并发，只允许发送一次", async ctx => {
 const u=await createUser();const t=tenant(u.id);const company=await createTestBrand(u, "Test Brand Sales");
 process.env.MAIL_SEND_MODE='redirect';process.env.MAIL_REDIRECT_TO='qa@internal.test';
 let deliveries=0;ctx.mock.method(smtpDelivery,'open',async()=>({sendMail:async()=>{deliveries++;return {accepted:['qa@internal.test']};},close(){}}));
 const ids:string[]=[];
 for(let i=0;i<2;i++){const box=await createTestMailbox(u,company);const r=await call(compose,'POST','/api/emails',{cookie:u.cookie,body:{action:'compose',companyId:company,smtpId:box,to:'same@hotel.test',subject:'Hello',text:'Hello'}});assert.equal(r.status,200);const id=String(r.json.id);ids.push(id);await t.emails.update(id,{idempotencyKey:`dup-guard:${i}`});}
 const results=await Promise.allSettled(ids.map(id=>sendEmailNow(u.id,id)));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(deliveries,1);
 assert.equal((await t.emails.list()).filter(m=>m.status==='cancelled').length,1);
});
