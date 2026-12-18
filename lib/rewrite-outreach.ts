import {createHash} from "node:crypto";
import {and,eq,sql} from "drizzle-orm";
import {schema,tenant,httpError} from "./tenancy";
import {storedResearch} from "./autopilot/rewrite";
import {composeLeadDraft} from "./autopilot/pipeline";
import {effectiveProduct} from "./product-lines";
import {STYLE_VERSION} from "./write-email";
import type {completeChat} from "./ai";

type Mail=typeof schema.emails.$inferSelect;
const fingerprint=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
function mailVersion(m:Mail){
  return fingerprint([m.status,m.to,m.companyId,m.campaignId,m.smtpId,m.subject,m.text,m.subjects,m.signatureText,m.signatureImageId,
    m.manualApprovedAt,m.researchSnapshot,m.parentId,m.followUpN,m.styleVersion,m.language]);
}
export type DraftRewriteProposal={userId:string;emailId:string;companyId:string;mailVersion:string;companyVersion:string;
  patch:Partial<typeof schema.emails.$inferInsert>};

/** Prepare against saved evidence only. Existing drafts are never silently replaced on failure. */
export async function prepareDraftRewrite(userId:string,emailId:string,complete?:typeof completeChat):Promise<DraftRewriteProposal>{
  const t=tenant(userId),mail=await t.emails.get(emailId);
  if(!mail||mail.deletedAt||mail.deliveryIssue||mail.status!=="draft"||mail.parentId||mail.followUpN||mail.idempotencyKey.startsWith("reply:"))throw httpError(409,"只能重写尚未排队的首封开发信草稿");
  const company=await t.companies.get(mail.companyId);
  const lead=await t.customers.find(eq(sql`lower(${schema.customers.email})`,mail.to.toLowerCase()));
  const campaign=mail.campaignId?await t.campaigns.get(mail.campaignId):undefined;
  if(!company||!lead||(mail.campaignId&&(!campaign||campaign.companyId!==company.id)))throw httpError(409,"草稿品牌、任务或客户资料不完整");
  const research=await storedResearch(t,mail,lead.id);
  const out=await composeLeadDraft(userId,lead,company,effectiveProduct(campaign?.product||"",company.product),research,mail.campaignId,complete,mail.id);
  if(out.written.degraded||!out.review?.confirmable)throw httpError(422,out.written.degraded?out.written.reason:"新稿未通过完整质检，原信保留");
  return {userId,emailId,companyId:company.id,mailVersion:mailVersion(mail),companyVersion:fingerprint(company),patch:{
    subject:out.written.subject,subjects:JSON.stringify(out.written.subjects),...out.signed,
    subjectVariant: out.written.subjectVariant,
    personalization:out.personalization,language:out.language,styleVersion:STYLE_VERSION,degraded:false,
    follow1:out.written.follow1,follow2:out.written.follow2,followPlan:out.written.followPlan?JSON.stringify(out.written.followPlan):"",salesStrategy:out.salesStrategy,
    qualityScore:out.review.final_score,qualityReport:JSON.stringify(out.review),status:"draft",scheduledAt:null,manualApprovedAt:null,
    recipientRiskApproved:false,error:"",
  }};
}

/** Compare versions again when installing proposals generated on an isolated snapshot. No billing or queueing. */
export async function commitDraftRewrite(proposal:DraftRewriteProposal){
  const {userId,emailId,companyId}=proposal;
  return tenant(userId).atomic(async(t,tx)=>{
    await tx.execute(sql`select id from companies where id=${companyId} and user_id=${userId} for share`);
    await tx.execute(sql`select id from emails where id=${emailId} and user_id=${userId} for update`);
    const mail=await t.emails.get(emailId),company=await t.companies.get(companyId);
    if(!mail||!company||mailVersion(mail)!==proposal.mailVersion||fingerprint(company)!==proposal.companyVersion)
      throw httpError(409,"草稿或公司资料已变化，未覆盖现有记录");
    await t.emails.updateWhere(and(eq(schema.emails.id,emailId),eq(schema.emails.status,"draft"))!,proposal.patch);
    return emailId;
  });
}
