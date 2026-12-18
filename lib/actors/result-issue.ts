/** 平台运行成功不代表拿到了业务数据。只识别明确的结构化限制，普通空结果不算故障。 */
export function actorResultIssue(items: unknown[]): string {
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (row._upgradeRequired === true) return "采集器返回订阅或使用次数限制，未取得有效数据；请检查该 actor 的使用权限";
    const code = String(row.code || row.kind || row.status || "").toLowerCase();
    if ((row.type === "error" || row.error) && /quota_exceeded|rate_limit|insufficient_funds|subscription_required|upgrade_required/.test(code)) {
      return "采集器返回额度、频率或订阅限制，未完成有效查询";
    }
  }
  return "";
}
