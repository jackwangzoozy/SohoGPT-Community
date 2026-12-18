/**
 * 搜索层手动探针：npm run search:probe
 *
 * 直接打真实服务，看四件事：谁给的、兜底有没有用上、耗时、邮箱可信度。
 * 只读、不写库、不扣平台积分；会消耗 Exa / Hunter / Tavily 的额度。
 */
import fs from "node:fs";
import path from "node:path";

// 手动加载 .env.local（tsx 不像 Next 会自动读）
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

function show(label: string, outcome: any, pick: (x: any) => string) {
  console.log(`\n=== ${label} ===`);
  console.log(
    "provider:",
    outcome.provider || "(none)",
    "| fallback:",
    outcome.fallback,
    "| items:",
    outcome.items.length,
    outcome.error ? `| error: ${outcome.error}` : "",
  );
  for (const a of outcome.attempts) console.log(`  · ${a.provider} ${a.status} ${a.count} 条 ${a.ms ?? ""}ms ${a.error ?? ""}`);
  for (const item of outcome.items.slice(0, 6)) console.log("  -", pick(item));
}

async function main() {
  loadEnv();
  const { searchHealth, searchCompanies, searchWeb, findEmails } = await import("@/lib/search");
  console.log("health:", JSON.stringify(searchHealth()));

  const companies = await searchCompanies({
    query: "hotel linen and OS&E importer / distributor in Jeddah, Saudi Arabia",
    count: 5,
    countryIso: "SA",
    city: "Jeddah",
    objective: "Find real buyers that import hotel textiles, so a sourcing team can email them",
  });
  show("找公司 searchCompanies", companies, (c) => `${c.name} | ${c.domain} | ${c.city || "-"} ${c.country || "-"} | ${c.provider}`);

  // 1129：searchContacts 已随 Hunter 一起删除，找人由托管第 7–9 步负责
  const web = await searchWeb({ query: "RHT Beyond Linen Jeddah contact email", count: 3 });
  show("通用搜索 searchWeb", web, (w) => `${w.title} | ${w.url}`);

  const mails = await findEmails({ domain: "therhtgroup.com", company: "RHT - Beyond Linen", personName: "Biju Philip" });
  show("补邮箱 findEmails", mails, (m) => `${m.email} | ${m.confidence} | ${m.provider} | ${m.sourceUrl}`);

  // 1129：Hunter 已删除，两条 Discover 兜底链路的直测一并移除

  // 业务层：自动拓客用的发现入口（Exa 找公司 + 模型压中文简介）
  const { aiWebDiscover } = await import("@/lib/actors/ai-discovery");
  const picked = await aiWebDiscover({
    country: "沙特",
    countryEn: "Saudi Arabia",
    cities: ["Jeddah"],
    buyerType: "hotel supplies distributor",
    product: "hotel linen",
    count: 4,
    exclude: ["therhtgroup.com"],
  });
  console.log("\n=== 业务入口 aiWebDiscover ===");
  if (picked === null) console.log("  失败（服务异常，调用方会记为这一路失败）");
  else if (!picked.length) console.log("  没有新公司");
  for (const c of picked ?? []) console.log(`  - ${c.companyName} | ${c.website} | ${c.provider ?? "-"} | ${c.summary}`);
}

main().catch((e) => {
  console.error("probe failed:", e);
  process.exit(1);
});
