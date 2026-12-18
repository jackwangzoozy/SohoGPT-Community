import {seedVerifiedContact} from "./verified-contact-fixture";
import assert from "node:assert/strict";
import {before,after,test,type TestContext} from "node:test";
import {setupDb,teardownDb,call,createTestMailbox,createUser} from "./helpers";
import {generationFixture} from "./autopilot-fixture";
import {draftPersonalized} from "../lib/autopilot/pipeline";
import {mockEmailFromMessages} from "../scripts/mock-email.mjs";
import {smtpDelivery,sendEmailNow} from "../lib/mail";
import {POST,GET} from "../app/api/emails/route";
import {GET as campaignGet} from "../app/api/autopilot/campaigns/[id]/route";
import {campaignStats} from "../lib/autopilot/campaign-stats";
import {mailboxUsedToday} from "../lib/send-gate";
import {addressTaken} from "../lib/autopilot/pipeline";
import {sql} from "drizzle-orm";

before(()=>{process.env.MAIL_SEND_MODE="redirect";process.env.MAIL_REDIRECT_TO="qa@redirect.test";process.env.LEAD_ENRICH="off";return setupDb();});
after(teardownDb);
async function fixture(ctx:TestContext){
 const f=await generationFixture();
 await f.t.companies.update(f.companyId,{signature:"Hemu Sales Team"});
 const smtpId=await createTestMailbox(f.user,f.companyId);
 const original=await f.t.customers.get(f.leadId);
 await seedVerifiedContact(ctx,f.user,original!.email.replace("buyer@","casey@"),f.leadId);
 const draft=await draftPersonalized(f.user.id,f.leadId,f.campaignId,"autopilot",async m=>JSON.stringify(mockEmailFromMessages(m)));
 assert.ok(draft?.id);
 assert.equal((await f.t.emails.get(draft.id))?.recipientRisk,"","新鲜且地址匹配的独立核验证据不能被未请求验证的结果降级");
 await f.t.emails.update(draft.id,{smtpId,manualApprovedAt:new Date()});
 return {...f,smtpId,emailId:draft.id};
}
async function failDelivery(f:Awaited<ReturnType<typeof fixture>>,ctx:TestContext){
 ctx.mock.method(smtpDelivery,"open",async()=>({sendMail:async()=>{throw Object.assign(new Error("private server detail"),{code:"ETIMEDOUT"});},close(){}}));
 await assert.rejects(sendEmailNow(f.user.id,f.emailId));
 return (await f.t.emails.get(f.emailId))!;
}
test("投递失败退为问题草稿，退出发件箱与待确认，但保留发送尝试依据",async ctx=>{
 const f=await fixture(ctx);const mail=await failDelivery(f,ctx);
 assert.equal(mail.status,"draft");
 assert.ok(mail.sendingAt, mail.error);
 const inbox=await call(GET,"GET","/api/emails",{cookie:f.user.cookie,query:{tab:"drafts"}});
 assert.ok((inbox.json.emails as {id:string}[]).some(m=>m.id===mail.id));
 const detail=await call(campaignGet,"GET",`/api/autopilot/campaigns/${f.campaignId}`,{cookie:f.user.cookie,params:{id:f.campaignId}});
 const data=detail.json.detail as {pending:{id:string}[];stats:{draftsPending:number;draftsSent:number};leads:{id:string;mailStage:string}[]};
 assert.equal(data.pending.length,0);assert.equal(data.stats.draftsPending,0);assert.equal(data.stats.draftsSent,0);
 assert.equal(data.leads.find(l=>l.id===f.leadId)?.mailStage,"problem");
});
test("未知结果须核对才能标记已发，跨租户及重复操作不生效",async ctx=>{
 const f=await fixture(ctx);const mail=await failDelivery(f,ctx);
 const revision=(mail as unknown as {deliveryRevision?:number}).deliveryRevision??0;
 const body={action:"mark-sent",id:mail.id,revision,confirm:true,reviewNote:"已查阅邮箱投递日志，确认服务器接受本封邮件"};
 const outsider=await createUser();
 assert.equal((await call(POST,"POST","/api/emails",{cookie:outsider.cookie,body})).status,404);
 assert.equal((await call(POST,"POST","/api/emails",{cookie:f.user.cookie,body:{...body,confirm:false}})).status,400);
 assert.equal((await call(POST,"POST","/api/emails",{cookie:f.user.cookie,body})).status,200);
 assert.equal((await f.t.emails.get(mail.id))!.status,"sent");
 assert.equal((await f.t.customers.get(f.leadId))!.stage,"已联系");
 assert.equal((await call(POST,"POST","/api/emails",{cookie:f.user.cookie,body})).status,409);
});
test("确认未发才重排，同一条记录且不立即投递；旧核对不能覆盖新状态",async ctx=>{
 const f=await fixture(ctx);const mail=await failDelivery(f,ctx);
 const revision=(mail as unknown as {deliveryRevision?:number}).deliveryRevision??0;
 assert.equal((await call(POST,"POST","/api/emails",{cookie:f.user.cookie,body:{action:"queue",id:mail.id,confirm:true}})).status,409);
 const body={action:"retry",id:mail.id,revision,confirm:true,reviewNote:"已核对邮箱投递日志，确认此封没有发送",overrideQuality:true};
 assert.equal((await call(POST,"POST","/api/emails",{cookie:f.user.cookie,body})).status,200);
 const queued=(await f.t.emails.get(mail.id))!;assert.equal(queued.status,"queued");assert.ok(queued.scheduledAt!>new Date());
 assert.equal((await call(POST,"POST","/api/emails",{cookie:f.user.cookie,body})).status,409);
});
test("删除问题草稿是保留历史的隐藏操作；普通发送与排队均不能绕过",async ctx=>{
 const f=await fixture(ctx);const mail=await failDelivery(f,ctx);
 const body={action:"delete",id:mail.id,confirm:true};
 assert.equal((await call(POST,"POST","/api/emails",{cookie:f.user.cookie,body})).status,200);
 assert.ok(await f.t.emails.get(mail.id));
 const drafts=await call(GET,"GET","/api/emails",{cookie:f.user.cookie,query:{tab:"drafts"}});
 assert.ok(!(drafts.json.emails as {id:string}[]).some(m=>m.id===mail.id));
 await assert.rejects(sendEmailNow(f.user.id,mail.id));
 assert.notEqual((await call(POST,"POST","/api/emails",{cookie:f.user.cookie,body:{action:"queue",id:mail.id,confirm:true}})).status,200);
 assert.equal(await addressTaken(f.user.id,mail.to,f.companyId),true,"删除后不再自动重新生成");
 assert.equal(await mailboxUsedToday(f.user.id,f.smtpId,new Date()),1,"未知尝试仍占用当天发送名额");
});

test("排队中的删不掉，取消之后必须删得掉（提示让人先取消，取消完不能再拦）",async(ctx)=>{
 const f=await fixture(ctx);
 const queued=await call(POST,"POST","/api/emails",{cookie:f.user.cookie,body:{action:"queue",id:f.emailId,confirm:true,overrideQuality:true}});
 assert.equal(queued.status,200);
 const body={action:"delete",id:f.emailId,confirm:true};
 assert.equal((await call(POST,"POST","/api/emails",{cookie:f.user.cookie,body})).status,409,"在飞时不能直接删");
 assert.equal((await call(POST,"POST","/api/emails",{cookie:f.user.cookie,body:{action:"cancel",id:f.emailId}})).status,200);
 const tasks=await call(GET,"GET","/api/emails",{cookie:f.user.cookie,query:{tab:"tasks"}});
 assert.ok((tasks.json.emails as {id:string}[]).some(m=>m.id===f.emailId),"取消项还挂在待发送里");
 assert.equal((await call(POST,"POST","/api/emails",{cookie:f.user.cookie,body})).status,200);
 assert.ok((await f.t.emails.get(f.emailId))!.deletedAt);
 const left=await call(GET,"GET","/api/emails",{cookie:f.user.cookie,query:{tab:"tasks"}});
 assert.ok(!(left.json.emails as {id:string}[]).some(m=>m.id===f.emailId),"删除后不再出现在待发送");
});

test("问题、已发、排队的筛选数字只在同一函数计算；缺邮箱和生成失败不进入待确认",()=>{
 const jobs=["missing","failed","unknown","blocked","sent","queued","normal"].map((id)=>({customerId:id,emailId:id==="missing"?"":id,qualified:true,score:90,status:id==="failed"?"generation_failed":"drafted"}));
 const mails=[{id:"failed",status:"draft",degraded:true},{id:"unknown",status:"draft",degraded:false,deliveryIssue:"unknown"},{id:"blocked",status:"draft",degraded:false,deliveryIssue:"blocked"},{id:"sent",status:"sent",degraded:false},{id:"queued",status:"queued",degraded:false},{id:"normal",status:"draft",degraded:false}];
 const counts=campaignStats(jobs,mails,jobs.map(j=>({id:j.customerId,email:j.customerId==="missing"?"":j.customerId+"@buyer.test",replyIntent:""})));
 assert.equal(counts.problems,4);assert.equal(counts.pending,1);assert.equal(counts.sent,1);assert.equal(counts.queued,1);
 assert.equal(counts.filters["问题邮件"],counts.problems);assert.equal(counts.filters["已发送"],counts.sent);assert.equal(counts.filters["已排队"],counts.queued);
});
test("重排会继续检查禁止联系，失败时保留问题与核对版本",async ctx=>{
 const f=await fixture(ctx);const mail=await failDelivery(f,ctx);
 await f.t.suppressed.insert({id:crypto.randomUUID(),email:mail.to,createdAt:new Date()});
 const result=await call(POST,"POST","/api/emails",{cookie:f.user.cookie,body:{action:"retry",id:mail.id,revision:mail.deliveryRevision,confirm:true,reviewNote:"确认未发送",overrideQuality:true}});
 assert.equal(result.status,400);assert.equal((await f.t.emails.get(mail.id))!.deliveryIssue,"unknown");
 assert.equal((await f.t.emails.get(mail.id))!.deliveryRevision,mail.deliveryRevision);
});
test("数据库拒绝无效问题类型、负版本和非数组历史",async(ctx)=>{
 const f=await fixture(ctx);
 for(const expression of [sql`delivery_issue = 'invented'`,sql`delivery_revision = -1`,sql`delivery_history = '{}'::jsonb`]){
   await assert.rejects(f.t.atomic(async(_t,tx)=>tx.execute(sql`update emails set ${expression} where id=${f.emailId}`)));
 }
});
