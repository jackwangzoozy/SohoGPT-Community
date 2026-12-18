import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
const cli = createRequire(import.meta.url).resolve("tsx/cli");
const env = { ...process.env, MAIL_SECRET_KEY: randomBytes(32).toString("hex"), SESSION_SECRET: randomBytes(32).toString("hex"), MAIL_SEND_MODE: "redirect", MAIL_REDIRECT_TO: "qa@example.invalid", ALLOW_LIVE_MAIL: "0", WORKER_MODE:"off" };
for (const name of ["DATABASE_URL","TEST_DATABASE_URL","PGLITE_DIR","TARGET_DATABASE_URL"]) delete env[name];
const files = process.argv.slice(2);
const child = spawnSync(process.execPath,[cli,"--test","--test-concurrency=5",...(files.length ? files : ["tests/*.test.ts"])],{stdio:"inherit",env});
process.exitCode = child.status ?? 1;
