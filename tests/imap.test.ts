import assert from "node:assert/strict";
import { test } from "node:test";
import { describeImapFailure, imapClientConfig } from "../lib/imap";

test("QQ IMAP 993 带 servername 与 TLS 1.2", () => {
  const cfg = imapClientConfig({ host: "imap.qq.com", port: 993, user: "a@qq.com", pass: "secret" });
  assert.equal(cfg.secure, true);
  assert.equal(cfg.servername, "imap.qq.com");
  assert.equal(cfg.tls.servername, "imap.qq.com");
  assert.equal(cfg.tls.minVersion, "TLSv1.2");
  assert.equal(cfg.connectionTimeout, 20_000);
  assert.equal(cfg.auth.pass, "secret");
});

test("超时、证书、登录失败有可操作的中文说明", () => {
  const timeout = describeImapFailure("imap.qq.com", 993, Object.assign(new Error("socket hang up"), { code: "CONNECT_TIMEOUT" }));
  assert.match(timeout, /超时/);
  assert.match(timeout, /imap\.qq\.com/);
  assert.match(timeout, /servername/);
  assert.match(timeout, /授权码/);

  const cert = describeImapFailure("1.2.3.4", 993, Object.assign(new Error("Hostname/IP does not match certificate's altnames"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }));
  assert.match(cert, /证书/);

  const auth = describeImapFailure("imap.qq.com", 993, Object.assign(new Error("Invalid credentials"), { authenticationFailed: true }));
  assert.match(auth, /登录失败/);
});
