import { test } from "node:test";
import assert from "node:assert/strict";
import { tidyMarkdown } from "../lib/markdown-tidy";

test("星号内侧有空格的粗体会被修好", () => {
  assert.equal(tidyMarkdown("** 【推断】值得开发。**"), "**【推断】值得开发。**");
  assert.equal(tidyMarkdown("- ** 【推断】值得开发 **，依据是…"), "- **【推断】值得开发**，依据是…");
});

test("正常的粗体和普通文字不变", () => {
  const ok = "## 结论\n\n- **沙特**市场值得开发\n- 价格 2 * 3 = 6";
  assert.equal(tidyMarkdown(ok), ok);
});

test("井号后面没空格的标题补空格", () => {
  assert.equal(tidyMarkdown("##结论摘要\n正文"), "## 结论摘要\n正文");
  assert.equal(tidyMarkdown("## 已经正确"), "## 已经正确");
});

test("空内容不报错", () => {
  assert.equal(tidyMarkdown(""), "");
});

test("单个井号（编号、话题）不当成标题", () => {
  assert.equal(tidyMarkdown("#1 客户"), "#1 客户");
});
