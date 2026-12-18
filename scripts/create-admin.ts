import fs from "node:fs";
import path from "node:path";

function loadEnv() {
  const file = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    if (!process.env[m[1]!]) process.env[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, "");
  }
}

async function main() {
  loadEnv();
  const email = (process.argv[2] || "").trim().toLowerCase();
  if (process.argv.length !== 3 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("请指定管理员邮箱，密码只接受标准输入");
  if (!(process.env.ADMIN_EMAILS || "").toLowerCase().split(/[,，\s]+/).includes(email)) throw new Error("请先配置 ADMIN_EMAILS");
  if (process.stdin.isTTY) throw new Error("请通过安全的管道向标准输入提供密码");
  const password = fs.readFileSync(0, "utf8").replace(/\r?\n$/, "");
  if (password.trim().length < 16 || Buffer.byteLength(password) > 72 || /[\r\n]/.test(password)) throw new Error("密码至少 16 个字符，最多 72 字节");
  const { closeDb, migrateDb } = await import("@/lib/db");
  const { asSystem, schema } = await import("@/lib/tenancy");
  const { hashPassword } = await import("@/lib/auth");
  const { eq } = await import("drizzle-orm");

  await migrateDb();

  const credits = Number(process.env.ADMIN_CREDITS || 100000);
  const existing = await asSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email)).limit(1));
  const passwordHash = await hashPassword(password);

  let id: string;
  if (existing.length) {
    throw new Error("账号已存在，请使用重置密码流程");
  } else {
    id = crypto.randomUUID();
    await asSystem((tx) =>
      tx.insert(schema.users).values({
        id,
        email,
        passwordHash,
        name: "系统管理员",
        company: "",
        position: "管理员",
        credits,
        tokensUsed: 0,
        createdAt: new Date(),
      }),
    );
    await asSystem((tx) =>
      tx.insert(schema.transactions).values({
        id: crypto.randomUUID(),
        userId: id,
        kind: "gift",
        delta: credits,
        balanceAfter: credits,
        note: "管理员账号初始额度",
        createdAt: new Date(),
      }),
    );
    console.log(`[admin] 已创建：${email}`);
  }

  console.log("管理员创建完成");
  await closeDb();
}
main().catch(() => { console.error("创建失败。请检查邮箱白名单、账号状态、密码输入和数据库配置。"); process.exit(1); });
