import { z } from "zod";

export const campaignActionInput = z.object({
  action: z.enum(["start", "pause", "resume", "finish_pending", "retry_email", "stop", "skip", "adjust_budget", "boost", "top_up"]),
  companyId: z.string().min(1).optional(),
  unitId: z.string().optional(),
  country: z.string().optional(),
  buyerType: z.string().optional(),
  budgetMode: z.string().optional(),
  budgetValue: z.number().optional(),
  reserveCredits: z.number().optional(),
  capCredits: z.number().optional(),
  goalQualifiedLeads: z.number().optional(),
  dailyCapCredits: z.number().optional(),
  dailyCap: z.number().optional(),
  pace: z.string().optional(),
  autonomy: z.string().optional(),
  scoreThreshold: z.number().int().min(0).max(100).optional(),
  channels: z.array(z.string()).max(8).optional(),
  /** 改城市（托管流程的城市计划）：按国家整份替换，最多 120 个/国 */
  cityPlan: z.record(z.string(), z.array(z.string()).max(120)).optional(),
});
