/**
 * IMAP 连接参数与错误文案。
 * QQ 邮箱走 993 时，若流量经过代理而 TLS SNI（servername）不是 imap.qq.com，
 * 握手会停住不返回。这里显式带上 servername，并在超时后关掉套接字、给出可操作的错误。
 */

const CONNECT_MS = 20_000;

export function imapClientConfig(box: { host: string; port: number; user: string; pass: string }) {
  const host = box.host.trim();
  const ip = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
  const servername = ip ? "" : host;
  return {
    host,
    port: box.port,
    secure: box.port === 993,
    ...(servername ? { servername } : {}),
    auth: { user: box.user, pass: box.pass },
    logger: false as const,
    connectionTimeout: CONNECT_MS,
    greetingTimeout: CONNECT_MS,
    socketTimeout: 30_000,
    tls: {
      ...(servername ? { servername } : {}),
      minVersion: "TLSv1.2" as const,
      rejectUnauthorized: true,
    },
  };
}

export function describeImapFailure(host: string, port: number, e: unknown): string {
  const err = e as { code?: string; message?: string; authenticationFailed?: boolean };
  const code = err.code || "";
  const raw = (err.message || "未知错误").slice(0, 300);
  const qq = /qq\.com$/i.test(host) ? "QQ 邮箱请使用主机名 imap.qq.com、端口 993，以及邮箱设置里的授权码（不是 QQ 密码）。" : "";
  const sni = "若连接经过代理，TLS 的 servername（SNI）必须是邮箱服务器域名，不能是代理地址或 IP，否则握手会一直卡住。";

  if (code === "IMAP_TIMEOUT" || code === "CONNECT_TIMEOUT" || code === "GREETING_TIMEOUT" || /timed out|超时|ETIMEDOUT|handshake/i.test(raw)) {
    return `IMAP 连接超时：${CONNECT_MS / 1000} 秒内没有完成到 ${host}:${port} 的 TLS 握手或服务器问候。${qq}${sni}原始信息：${raw}`;
  }
  if (/certificate|altname|hostname|UNABLE_TO_VERIFY/i.test(raw) || code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    return `IMAP 证书校验失败（${host}）。请填写证书上的域名，不要用 IP。${qq}原始信息：${raw}`;
  }
  if (err.authenticationFailed || code === "AUTHENTICATIONFAILED" || /auth|invalid credentials|login failed|authentication/i.test(raw)) {
    return `IMAP 登录失败。${qq || "请检查用户名和授权码。"}原始信息：${raw}`;
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || /ENOTFOUND|getaddrinfo/i.test(raw)) {
    return `找不到 IMAP 主机 ${host}。${qq}`;
  }
  if (code === "ECONNREFUSED" || /ECONNREFUSED/.test(raw)) {
    return `IMAP 端口拒绝连接（${host}:${port}）。收件请使用 993。${qq}`;
  }
  return `IMAP 同步失败：${raw}${qq ? ` ${qq}` : ""}`;
}

/** 连接阶段的外层时限。imapflow 自己的 connectionTimeout 在部分代理路径上停不住时，由这里关掉客户端。 */
export async function connectImap(client: { connect: () => Promise<unknown>; close: () => void }, host: string, port: number) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        client.close();
      } catch {
        /* 套接字可能还没建好 */
      }
      reject(
        Object.assign(
          new Error(`IMAP 连接超时：${CONNECT_MS / 1000} 秒内未完成到 ${host}:${port} 的 TLS 握手`),
          { code: "IMAP_TIMEOUT" },
        ),
      );
    }, CONNECT_MS + 2_000);
  });
  try {
    await Promise.race([client.connect(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
