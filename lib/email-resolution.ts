import {and,eq,inArray,sql} from "drizzle-orm";
import {schema,tenant,httpError} from "./tenancy";
import {auditDelivery,deliveryProblemPatch,isDeliveryProblem} from "./email-workflow";
import {markContactedOnSend} from "./customers";

export async function holdDeliveryProblem(userId:string,emailId:string,issue:"blocked"|"unknown"|"failed",reason:string){
  return tenant(userId).atomic(async(t,tx)=>{
    await tx.execute(sql`select id from emails where id=${emailId} and user_id=${userId} for update`);
    const mail=await t.emails.get(emailId);
    if(!mail||mail.deletedAt||!["draft","queued","sending","unknown","blocked"].includes(mail.status))return false;
    await t.emails.update(emailId,deliveryProblemPatch(mail,issue,reason));return true;
  });
}

export async function markReviewedSent(userId:string,emailId:string,revision:number,note:string){
  return tenant(userId).atomic(async(t,tx)=>{
    await tx.execute(sql`select id from emails where id=${emailId} and user_id=${userId} for update`);
    const mail=await t.emails.get(emailId);
    if(!mail)throw httpError(404,"邮件不存在");
    if(mail.deletedAt||!isDeliveryProblem(mail)||mail.deliveryRevision!==revision)throw httpError(409,"问题邮件已变化，请刷新后重新核对");
    if(!note.trim())throw httpError(400,"请填写核对依据");
    await t.emails.update(emailId,{status:"sent",deliveryIssue:"",deliveryRevision:revision+1,
      deliveryHistory:auditDelivery(mail,"confirmed_sent",note.trim()),error:""});
    await markContactedOnSend(userId,mail.to,{emailId,companyId:mail.companyId,managed:["autopilot","scheduled"].includes(mail.origin),tx});
    return {ok:true};
  });
}

export async function deleteDraft(userId:string,emailId:string){
  return tenant(userId).atomic(async(t,tx)=>{
    await tx.execute(sql`select id from emails where id=${emailId} and user_id=${userId} for update`);
    const mail=await t.emails.get(emailId);
    if(!mail)throw httpError(404,"邮件不存在");
    if(mail.deletedAt) return {ok:true};
    // 「已取消」同样算未排队：报错提示就是让人「先取消排队」，取消完必须删得掉，否则提示自相矛盾
    if(!["draft","blocked","unknown","cancelled"].includes(mail.status))throw httpError(409,"只能删除未排队的草稿，请先取消排队");
    await t.emails.update(emailId,{deletedAt:new Date(),status:"cancelled",scheduledAt:null,manualApprovedAt:null,
      deliveryRevision:mail.deliveryRevision+1,deliveryHistory:auditDelivery(mail,"deleted","用户删除草稿，保留问题核对记录")});
    await t.campaignJobs.updateWhere(and(eq(schema.campaignJobs.emailId,emailId),
      inArray(schema.campaignJobs.status,["drafted","queued","generation_failed","writing","rewriting"]))!,{status:"email_deleted"});
    return {ok:true};
  });
}

export function smtpProblemReason(error:unknown){
  const e=error as {code?:string;responseCode?:number};
  if(e.code==="EAUTH")return "发件邮箱认证失败，请核对邮箱配置和授权码后再处理";
  if(e.responseCode&&e.responseCode>=500)return `发件服务器拒绝本次投递（${e.responseCode}），请先核对投递记录和收件地址`;
  if(["ETIMEDOUT","ESOCKET","ECONNECTION","ECONNRESET"].includes(e.code||""))return "发送连接中断或超时，结果未知，请先核对邮箱服务商的投递记录";
  return "发送失败或结果未知，请先核对邮箱服务商的投递记录";
}
