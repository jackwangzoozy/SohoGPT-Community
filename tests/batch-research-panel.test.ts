/**
 * 0125 批量背调面板：组件 SSR + 入口/恢复语义 + GET 契约。
 * 浏览器点击交互由 bridge ui-check-runtime（playwright-core + 系统 Edge）覆盖。
 */
import "./react-jsx-global";
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import BatchResearchPanel, { MAX_SELECTED, buildGetQuery, labelOf, resumable, startBlockedReason, stopBusy } from "../app/dashboard/BatchResearchPanel";

const customers = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, companyName: `Company ${i}` }));
const render = (companyId: string, n: number) => renderToStaticMarkup(
  React.createElement(BatchResearchPanel, { companyId, companyName: companyId ? "Brand A" : "", customers: customers(n), onClose: () => {} }),
);

test("GET 契约：jobId 轮询也必须带 companyId（否则 400）", () => {
  assert.equal(buildGetQuery("brand-1", "job-9"), "companyId=brand-1&jobId=job-9");
  assert.equal(buildGetQuery("brand-1"), "companyId=brand-1");
  assert.ok(buildGetQuery("brand-1", "job-9").includes("companyId=brand-1"));
});

test("入口资格：无品牌/无选择/>50 阻止，50 放行", () => {
  assert.equal(startBlockedReason("", 3), "请先选择品牌");
  assert.equal(startBlockedReason("brand", 0), "请先勾选导入的新线索");
  assert.match(startBlockedReason("brand", 51), /51 家超出上限/);
  assert.equal(startBlockedReason("brand", MAX_SELECTED), "");
});

test("恢复语义：running/stopping 轮询，stopped/done 不轮询", () => {
  assert.equal(resumable("running"), true);
  assert.equal(resumable("stopping"), true);
  assert.equal(resumable("stopped"), false);
  assert.equal(resumable("done"), false);
  assert.equal(stopBusy("stopping"), true);
});

test("文案：背调后自动生成草稿，明确不排期不发送", () => {
  const html = render("brand-1", 2);
  assert.match(html, /背调完成后自动生成草稿/);
  assert.match(html, /不排期、不发送/);
  assert.equal(/仅做背调研究，不生成草稿/.test(html), false);
});

test("阶段标签：researched 是待起草，不等于已起草；unknown 不等于成功", () => {
  assert.equal(labelOf("researched"), "研究成功待起草");
  assert.equal(labelOf("drafting"), "正在写信");
  assert.equal(labelOf("drafted"), "已保存草稿");
  assert.equal(labelOf("unknown"), "结果未知");
  assert.notEqual(labelOf("researched"), labelOf("drafted"));
  assert.equal(labelOf("researched", false), "研究成功", "旧 research-only 任务不暗示待写");
});

test("渲染：>50 显示真实数量不 slice；无品牌禁用；无自动起草选项", () => {
  const over = render("brand-1", 51);
  assert.match(over, /已选 51 家/);
  assert.match(over, /超出上限/);
  assert.equal(over.includes("已选 50 家"), false);
  const empty = render("", 2);
  assert.match(empty, /请先选择品牌/);
  assert.match(empty, /disabled=""/);
  assert.equal(/自动起草|auto/i.test(empty), false);
});
