/**
 * 供应商密钥的「环境变量」来源。
 *
 * 历史部署用 .env 配密钥；API管理中心上线后以数据库账户为运行时来源，
 * 但升级当天不能因为「还没在后台加账户」就全线停摆：没有数据库账户时回落到这里。
 *
 * 注意：这是**兼容层**，不是第二套调度。数据库里一旦有可用账户，就优先用账户；
 * 环境变量只在「该供应商一个账户都没有」时兜底（见 scheduler.accountCandidates）。
 */
import { aiKey, apifyToken as envApifyToken, exaKey, tavilyKey } from "@/lib/env";

export const envKeyForProvider = (providerId: string): string => {
  switch (providerId) {
    case "exa":
      return exaKey();
    case "tavily":
      return tavilyKey();
    case "apify":
      return envApifyToken();
    case "deepseek":
      return aiKey();
    case "cloudflare": {
      const v = process.env.CLOUDFLARE_AI_TOKEN || process.env.CF_API_TOKEN || "";
      return v.trim();
    }
    default:
      return "";
  }
};

export const apifyToken = () => envApifyToken();
export const deepseekKeyOf = () => aiKey();
