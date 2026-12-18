/**
 * 视觉模块手动探针：npm run vision:probe [图片路径]
 *
 * 不带参数 = 只看额度状态（**不消耗任何额度**，可以随时跑）。
 * 带图片路径 = 真的识别一次（会消耗 1 次额度，3.6 Flash 一天只有 20 次，别反复跑）。
 *
 * 不写库、不落盘图片，只打印：这次用了哪个模型、耗时、正文前几行、识别后剩余额度。
 */
import fs from "node:fs";
import path from "node:path";
import { DESCRIBE_PROMPT, readImages, visionStatus } from "../lib/vision";

// 手动加载 .env.local（tsx 不像 Next 会自动读；lib/vision 里的 env 都是调用时才读，所以放这儿也生效）
function loadEnv() {
  const envFile = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(envFile)) return;
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const k = m[1]!;
    const v = m[2]!.trim().replace(/^["']|["']$/g, "");
    if (!process.env[k]) process.env[k] = v;
  }
}

function printStatus() {
  const status = visionStatus();
  console.log(`\n=== 视觉模型 ===`);
  console.log(status.available ? `可用，当前优先：${status.model}` : `不可用：${status.reason}`);
  console.log("\n模型                      今日已用/上限    本分钟/上限    状态");
  console.log("-".repeat(74));
  for (const m of status.models) {
    const today = m.dailyLimit ? `${m.usedToday}/${m.dailyLimit}` : `${m.usedToday}/不限`;
    const minute = m.rpmLimit ? `${m.usedThisMinute}/${m.rpmLimit}` : `${m.usedThisMinute}/不限`;
    console.log(`${m.label.padEnd(26)}${today.padEnd(16)}${minute.padEnd(15)}${m.available ? "可用" : m.reason}`);
  }
}

async function main() {
  loadEnv();
  printStatus();

  const file = process.argv[2];
  if (!file) {
    console.log("\n（没给图片路径，只看了状态。要真识别一张：npm run vision:probe -- 图片路径）");
    return;
  }

  const bytes = fs.readFileSync(path.resolve(file));
  const mime = /\.png$/i.test(file) ? "image/png" : /\.webp$/i.test(file) ? "image/webp" : "image/jpeg";
  console.log(`\n=== 识别 ${path.basename(file)}（${Math.round(bytes.length / 1024)}KB）===`);

  const started = Date.now();
  const result = await readImages([`data:${mime};base64,${bytes.toString("base64")}`], DESCRIBE_PROMPT, { maxTokens: 800 });
  console.log(`耗时 ${Date.now() - started}ms`);

  if (!result.ok) {
    console.log(`失败（${result.code}）：${result.message}`);
  } else {
    console.log(`模型：${result.label}（tier=${result.tier}，图 ${result.images} 张，输入 ${result.promptTokens || "未回报"} tokens）`);
    console.log(`\n${result.text}`);
  }

  printStatus();
}

void main();
