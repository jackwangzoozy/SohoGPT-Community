import assert from "node:assert/strict";
import {test} from "node:test";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import MailTimes from "../app/emails/MailTimes";

test("发件箱分别显示计划与实际发起时间，同一计划不掩盖实际间隔",()=>{
  const html=renderToStaticMarkup(createElement(MailTimes,{status:"sent",scheduledAt:"2026-11-19T02:00:00Z",sendingAt:"2026-11-19T02:01:56Z",createdAt:"2026-11-18T10:00:00Z"}));
  assert.match(html,/计划时间/);assert.match(html,/实际发起发送时间/);
  assert.match(html,/dateTime="2026-11-19T02:00:00Z"/i);assert.match(html,/dateTime="2026-11-19T02:01:56Z"/i);
});
test("历史实际时间缺失时明确未记录，不用创建或计划时间冒充",()=>{
  const html=renderToStaticMarkup(createElement(MailTimes,{status:"unknown",scheduledAt:null,sendingAt:null,createdAt:"2026-11-18T10:00:00Z"}));
  assert.match(html,/未设置/);assert.match(html,/未记录/);assert.doesNotMatch(html,/2026/);
});
