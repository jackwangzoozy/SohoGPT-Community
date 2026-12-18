/**
 * 定时任务的 agent 执行器。
 * prompt 是用户写的自由文本。到点后在服务端跑完工具循环（查线索、背调式只读、写草稿、
 * 自动任务模式下 queue_email），不依赖浏览器。
 */
import { aiConfigResolved, estimateTokens, streamChat, type ChatMessage, type ToolCall } from "@/lib/ai";
import { spendCredits } from "@/lib/billing";
import { tenant } from "@/lib/tenancy";
import { TOOL_DEFS, preflightTool, runTool, toolRisk, type ToolResult } from "@/lib/tools";

const MAX_ROUNDS = 6;
const AGENT_MS = 90_000;

const SYSTEM = `你是外贸工作台的定时任务执行器，正在无人值守地执行用户预先写好的任务。
规则：
- 严格按任务指令行事。需要客户数据时调用 list_leads 或 get_company，不要编造客户、认证、案例、价格。
- 背调只使用客户库和工具返回的已有信息。
- 自动任务只能写首封，不生成跟进或回复；客户回信由员工处理。
- 写开发信用 save_draft。对话模式不能发信；当前是自动任务模式，只有任务明确要求发送时才调用 queue_email。
- queue_email 会按客户时区排队，并遵守禁止联系名单和每日上限。它拒绝时不要重试同一封，记入总结即可。
- 付费采集（run_channel / call_actor / search_leads）只有任务明确要求时才调用。
- 最后用简短中文总结做了什么、成功几条、跳过几条。不要声称已经发出尚未排队的邮件。`;

export async function runScheduledAgent(input: {
  userId: string;
  taskId: string;
  title: string;
  prompt: string;
  timezone: string;
}): Promise<{ summary: string }> {
  const cfg = await aiConfigResolved();
  if (!cfg.key || process.env.AI_MOCK === "1") {
    throw new Error("未配置模型密钥（DEEPSEEK_API_KEY），定时任务无法调用模型");
  }
  const user = await tenant(input.userId).me();
  if (!user) throw new Error("用户不存在");
  if (user.credits <= 0) throw new Error("积分不足，定时任务本次未执行");

  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM },
    {
      role: "user",
      content: `任务标题：${input.title}\n时区：${input.timezone}\n\n任务指令：\n${input.prompt}`,
    },
  ];

  const ac = new AbortController();
  const killer = setTimeout(() => ac.abort(), AGENT_MS);
  const toolLog: { name: string; ok: boolean; detail: string }[] = [];
  let text = "";
  let usage = { prompt: 0, completion: 0, total: 0 };

  try {
    try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (ac.signal.aborted) throw new Error("定时任务执行超时");
      const pending: { index: number; id: string; name: string; args: string }[] = [];
      let roundText = "";
      let reason = "stop";

      for await (const d of streamChat(cfg, messages, { tools: TOOL_DEFS, signal: ac.signal })) {
        if (d.type === "text") {
          text += d.value;
          roundText += d.value;
        } else if (d.type === "usage") {
          usage = {
            prompt: usage.prompt + d.value.prompt,
            completion: usage.completion + d.value.completion,
            total: usage.total + d.value.total,
          };
        } else if (d.type === "tool_start") {
          const slot = pending.find((p) => p.index === d.index);
          if (slot) {
            slot.name = slot.name || d.name;
            slot.id = slot.id || d.id;
          } else pending.push({ index: d.index, id: d.id, name: d.name, args: "" });
        } else if (d.type === "tool_args") {
          const slot = pending.find((p) => p.index === d.index);
          if (slot) slot.args += d.chunk;
        } else if (d.type === "finish") {
          reason = d.reason;
        }
      }

      if (reason !== "tool_calls" || pending.length === 0) break;

      const toolCalls: ToolCall[] = pending.map((p) => ({
        id: `call_${crypto.randomUUID()}`,
        type: "function",
        function: { name: p.name, arguments: p.args || "{}" },
      }));
      messages.push({ role: "assistant", content: roundText, tool_calls: toolCalls });

      for (const call of toolCalls) {
        const name = call.function.name;
        const args = call.function.arguments;
        const ctx = {
          userId: input.userId,
          conversationId: `sched:${input.taskId}`,
          callId: call.id,
          mode: "scheduled" as const,
          timezone: input.timezone,
        };
        const risk = toolRisk(name);
        let result: ToolResult;
        if (risk === "read" || risk === "write") {
          result = await runTool(name, args, ctx);
        } else {
          const pre = await preflightTool(name, args, ctx);
          result = pre.proceed ? await runTool(name, args, ctx) : pre.result;
        }
        const detail = result.ok ? "ok" : result.error || "失败";
        toolLog.push({ name, ok: result.ok, detail: detail.slice(0, 180) });
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify(result).slice(0, 4000),
        });
      }
    }
    } catch (e) {
      if (ac.signal.aborted) throw new Error("定时任务执行超时");
      throw e;
    }
  } finally {
    clearTimeout(killer);
  }

  if (ac.signal.aborted) throw new Error("定时任务执行超时");
  if (!text.trim() && toolLog.length === 0) throw new Error("模型没有返回内容");

  if (!usage.total) {
    const prompt = messages.reduce((n, m) => n + ("content" in m ? estimateTokens(String(m.content ?? "")) : 0), 0);
    const completion = estimateTokens(text);
    usage = { prompt, completion, total: prompt + completion };
  }
  const cost = Math.max(1, Math.ceil(usage.total / 1000));
  const charged = await spendCredits(input.userId, cost, `定时任务「${input.title.slice(0, 40)}」`).catch(() => false);

  const tools = toolLog.map((t) => `${t.ok ? "✓" : "✗"} ${t.name}${t.ok ? "" : `（${t.detail}）`}`).join("；");
  const summary = [text.trim().slice(0, 1500), tools && `工具：${tools}`, charged ? `扣 ${cost} 积分` : "积分未扣（余额不足或记账失败）"]
    .filter(Boolean)
    .join("\n")
    .slice(0, 4000);
  return { summary };
}
