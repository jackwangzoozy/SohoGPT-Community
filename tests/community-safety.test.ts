import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {sendGuard} from "../lib/mail";
import {sessionSecretRequired} from "../lib/auth";
test("unknown and missing delivery modes fail closed",()=>{
  for(const mode of ["","typo","live"]){process.env.MAIL_SEND_MODE=mode;assert.equal(sendGuard().mode,"off")}
});
test("production requires a session secret even on embedded storage",()=>{
  Object.assign(process.env,{NODE_ENV:"production",DATABASE_URL:"",REQUIRE_SESSION_SECRET:""});
  assert.equal(sessionSecretRequired(),true);
});
test("admin bootstrap has no fallback password or password echo",()=>{
  const src=readFileSync("scripts/create-admin.ts","utf8");
  assert.equal(/process.argv\[3\]|console.log.*\$\{password\}/.test(src),false);
});

test("verification never logs codes or silently redirects account recovery",()=>{
 const src=readFileSync("lib/verify-code.ts","utf8");
 assert.equal(/log\.info.*\$\{code\}/.test(src),false);
 assert.match(src,/sendGuard\(\)\.mode !== "live"/);
});

test("missing secrets cannot sign sessions or encrypt mailbox credentials",async()=>{
  const {signSession}=await import("../lib/auth");
  const {sealSecret}=await import("../lib/secret-box");
  Object.assign(process.env,{NODE_ENV:"development",SESSION_SECRET:"",MAIL_SECRET_KEY:""});
  await assert.rejects(signSession("sample"));
  assert.throws(()=>sealSecret("sample"));
});

test("middleware and API share a single fail-closed session key",()=>{
 const src=readFileSync("middleware.ts","utf8");
 assert.equal(src.includes("DEV_SECRET"),false);
 assert.match(src,/sessionKey/);
});
