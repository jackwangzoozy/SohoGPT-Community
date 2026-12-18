/**
 * 托管流程的「采集主路」判定与域名工具。
 *
 * 1129：Hunter 全套已弃用。这个文件原来还承载三件事 —— 按域名买决策人邮箱
 * （domain-search）、按邮箱反查身份（combined/find）、把结果落库（applyHarvest），
 * 现在一并删除。剩下两件事仍然被多处依赖：
 *
 *   1. `sourcingMode()` 的两档判定（hybrid = 搜索层 + Apify 兜底；apify = 只走 Apify）
 *   2. `siteDomain()`：从官网地址取可注册域名（找人 / 补邮箱 / 抓取都要用）
 */
import { sourcingMode } from "@/lib/env";
import { hostOf, registrableDomain } from "@/lib/actors/leads";

/** 搜索层先试？apify 模式下完全跳过 */
export function searchLayerFirst(): boolean {
  return sourcingMode() !== "apify";
}

/** 从官网地址取可注册域名；取不到返回空串（没有域名就没法按域名找人/补邮箱） */
export function siteDomain(website: string): string {
  const host = hostOf(String(website || "").trim());
  return host ? registrableDomain(host) : "";
}
