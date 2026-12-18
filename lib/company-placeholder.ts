/**
 * 「添加第一家公司」的占位公司。
 *
 * 首页那个按钮不跳设置页，而是直接进对话式建档；但建档状态机是按公司存的
 * （`companies.onboarding_step`），没有公司就没地方落进度，所以先建一条占位公司、
 * 再把对话绑上去。占位名会在「确认写入」时被草案里的真名覆盖（见 `lib/onboarding.ts`）。
 *
 * 单独一个文件是因为**客户端也要用这个常量**（`app/page.tsx`），而 `lib/onboarding.ts`
 * 引了 AI 和官网抓取，不能被客户端 import。
 */
export const PLACEHOLDER_COMPANY_NAME = "我的公司";

/** 还是占位名（或压根没名字）= 可以让 AI 整理出来的真名覆盖 */
export function isPlaceholderCompanyName(name: string): boolean {
  const value = String(name || "").trim();
  return !value || value === PLACEHOLDER_COMPANY_NAME;
}
