import assert from "node:assert/strict";
import { before, test } from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ApprovalItem } from "../app/autopilot/Approvals";
let Approvals: typeof import("../app/autopilot/Approvals").default;
before(async()=>{(globalThis as unknown as {React:typeof React}).React=React;Approvals=(await import("../app/autopilot/Approvals")).default;});

function item(reviewed = false, email = "info@buyer.test"): ApprovalItem {
 return {leadId:"lead",company:"Buyer Company",country:"US",buyerType:"retailer",email,score:90,reason:"经营匹配",mail:{id:"draft",subject:"Feeding range",text:"Dear Buyer Company team,\n\nCould you forward this to purchasing?",emailContact:{address:email,purpose:"公司通用联系",explanation:"确认来源与用途后使用。",blockedReason:"",needsReview:!reviewed,reviewed,reviewNote:reviewed?"官网列为业务联系，可转交采购":"",sourceUrls:["https://buyer.test/contact"],provider:"官网采集",verification:"公开发现，未完成收件核验"}}};
}
function render(value: ApprovalItem) {return renderToStaticMarkup(createElement(Approvals,{items:[value],threshold:70,onChanged:()=>{},onOpenLead:()=>{}}));}
test("0108 待确认页展示真实地址、用途、来源与独立核验结论；未确认用途不混入批量通过",()=>{
 const html=render(item());
 for(const text of ["info@buyer.test","邮箱用途","公司通用联系","收件核验","未完成收件核验","官网采集","https://buyer.test/contact"])assert.ok(html.includes(text),text);
 assert.doesNotMatch(html,/批量通过可直接确认/);
});
test("0108 有用途依据才可批量确认；隐私邮箱即使携带已确认状态也不能混入",()=>{
 const reviewed=render(item(true));assert.match(reviewed,/人工确认依据/);assert.doesNotMatch(reviewed,/批量通过可直接确认/,"确认用途不能代替独立收件验证");
 const blocked=render(item(true,"privacypolicy@buyer.test"));assert.match(blocked,/不适合发送开发信/);assert.doesNotMatch(blocked,/批量通过可直接确认/);
});
