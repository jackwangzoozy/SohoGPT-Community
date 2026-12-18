/**
 * Read-only, fail-closed corroboration against DEMOFEED KB-B's official
 * product-page archives. This is not a storefront check or a price feed.
 */
export const DEMOFEED_PRODUCT_KB_ID = "00000000-0000-4000-8000-000000000001";
const ORIGIN = "http://127.0.0.1:8090";
const UUID = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const UUID_RE = new RegExp("^" + UUID + "$", "i");
const SKU_RE = /^PAW-[A-Z0-9]{2,6}-[A-Z0-9]{2,20}$/;
const TITLE_RE = /^PAW-[A-Z0-9]{2,6}-[A-Z0-9]{2,20}_官网商品档案\.md$/;
const PROTOCOLS = ["2025-03-26", "2025-06-18", "2025-11-25"] as const;
const RESULT_LIMIT = 10;
const RESPONSE_LIMIT = 256 * 1024;
type Obj = Record<string, unknown>;
type Env = Record<string, string | undefined>;

export type DemoFeedKbBEvidence = {
  source: "demofeed-kb-b";
  knowledgeBaseId: typeof DEMOFEED_PRODUCT_KB_ID;
  documentId: string;
  documentTitle: string;
  sku: string;
  officialUrl: string;
  checkedAt: string;
  archiveCheckedDate: string | null;
};
type Options = { env?: Env; fetchImpl?: typeof fetch };
type Header = { officialUrl: string; archiveCheckedDate: string | null };

function asObj(value: unknown): Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
}

function validId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function archiveTitle(value: unknown): value is string {
  return typeof value === "string" && TITLE_RE.test(value);
}

function officialPath(value: unknown): string | null {
  // Accept exact canonical product URLs only; query, hash, alternate hosts,
  // and same-origin non-product routes are evidence mismatches.
  return typeof value === "string" &&
    /^https:\/\/demo-pet\.example\/products\/[a-z0-9]+(?:-[a-z0-9]+)*\/?$/.test(value) ?
    value.replace(/\/$/, "") : null;
}

function archiveHeader(raw: unknown, sku: string): Header | null {
  if (typeof raw !== "string" || raw.length > 8192) return null;
  const lines = raw.split(/\r?\n/);
  const fields = (name: string) => lines.filter((line) => line.startsWith("- " + name + "："))
    .map((line) => line.slice(name.length + 3).trim());
  const urls = fields("官网商品页");
  const models = fields("基础型号");
  const dates = fields("核对日期");
  if (urls.length !== 1 || models.length !== 1 || dates.length > 1) return null;
  const officialUrl = officialPath(urls[0]);
  const parsedModels = models[0].split(/[,，、]/u).map((item) => item.trim());
  if (!officialUrl || !parsedModels.every((item) => SKU_RE.test(item)) || !parsedModels.includes(sku)) return null;
  const archiveCheckedDate = dates.length && /^\d{4}-\d{2}-\d{2}$/.test(dates[0]) ? dates[0] : null;
  return { officialUrl, archiveCheckedDate };
}

async function readLimited(response: Response): Promise<string> {
  if (Number(response.headers.get("content-length")) > RESPONSE_LIMIT || !response.body) {
    throw new Error("MCP response size");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > RESPONSE_LIMIT) throw new Error("MCP response size");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function decodeReply(text: string, type: string, id: number): Obj {
  const messages: unknown[] = [];
  if (type.split(";")[0].trim().toLowerCase() === "application/json") {
    messages.push(JSON.parse(text));
  } else if (type.split(";")[0].trim().toLowerCase() === "text/event-stream") {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, "")).join("\n");
      if (data) messages.push(JSON.parse(data));
    }
  } else {
    throw new Error("MCP content type");
  }
  const replies = messages.map(asObj).filter((m) => m.jsonrpc === "2.0" && m.id === id);
  if (replies.length !== 1 || "error" in replies[0] || !("result" in replies[0])) {
    throw new Error("MCP response");
  }
  return asObj(replies[0].result);
}

function toolPayload(result: Obj): Obj {
  if (result.isError === true) throw new Error("MCP tool error");
  if (result.structuredContent !== undefined) return asObj(result.structuredContent);
  // Older MCP Go servers can put the structured data in one text item.
  if (!Array.isArray(result.content) || result.content.length !== 1) throw new Error("MCP tool shape");
  const part = asObj(result.content[0]);
  if (part.type !== "text" || typeof part.text !== "string") throw new Error("MCP content shape");
  return asObj(JSON.parse(part.text));
}

function kbBTransport(url: string, token: string, fetchImpl: typeof fetch) {
  let id = 0;
  let protocol: string | undefined;
  let session: string | undefined;
  const signal = AbortSignal.timeout(5_000);
  async function rpc(method: string, params?: Obj, notify = false): Promise<Obj> {
    const requestId = notify ? null : ++id;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: "Bearer " + token,
    };
    if (protocol) headers["MCP-Protocol-Version"] = protocol;
    if (session) headers["MCP-Session-Id"] = session;
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}),
        ...(requestId === null ? {} : { id: requestId }) }),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    });
    if (!res.ok || res.redirected) throw new Error("MCP transport");
    if (requestId === null) {
      if (res.status !== 202 && res.status !== 204) throw new Error("MCP notification");
      return {};
    }
    const reply = decodeReply(await readLimited(res), res.headers.get("content-type") ?? "", requestId);
    if (method === "initialize") {
      if (!PROTOCOLS.some((p) => p === reply.protocolVersion)) throw new Error("MCP protocol");
      protocol = reply.protocolVersion as string;
      const nextSession = res.headers.get("mcp-session-id");
      if (nextSession !== null) {
        if (!/^[\x21-\x7e]{1,256}$/.test(nextSession)) throw new Error("MCP session");
        session = nextSession;
      }
    }
    return reply;
  }
  return {
    async init() {
      await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {},
        clientInfo: { name: "sohogpt-demofeed-kbb-readonly", version: "1.0.0" } });
      await rpc("notifications/initialized", undefined, true);
    },
    async call(name: "grep_chunks" | "read_document", args: Obj): Promise<Obj> {
      return toolPayload(await rpc("tools/call", { name, arguments: args }));
    },
  };
}

export async function corroborateDemoFeedSkuFromKbB(
  input: { sku: string; officialUrl: string; tenantId: string },
  options: Options = {},
): Promise<DemoFeedKbBEvidence | null> {
  // Server-only, opt-in. Never use NEXT_PUBLIC_ variables, cookies, or a token
  // belonging to an external or broader endpoint. No token in URL or logs.
  if (typeof window !== "undefined") return null;
  const env = options.env ?? process.env;
  const tenantId = env.DEMOFEED_KBB_TENANT_ID;
  if (!tenantId || tenantId !== tenantId.trim() || input.tenantId !== tenantId) return null;
  const url = env.DEMOFEED_KBB_MCP_URL;
  const token = env.DEMOFEED_KBB_MCP_TOKEN;
  const endpoint = new RegExp("^" + ORIGIN.replace(/\./g, "\\.") + "/mcp/" + UUID + "$", "i");
  if (!url || !endpoint.test(url) || !token || !/^mcp_[A-Za-z0-9_.~-]{12,240}$/.test(token)) return null;
  const { sku } = input;
  const officialUrl = officialPath(input.officialUrl);
  if (!officialUrl || !SKU_RE.test(sku)) return null;
  try {
    const mcp = kbBTransport(url, token, options.fetchImpl ?? fetch);
    await mcp.init();
    const hits = await mcp.call("grep_chunks", {
      knowledge_base_ids: [DEMOFEED_PRODUCT_KB_ID],
      query: "基础型号[^\\r\\n]*\\b" + sku + "\\b",
      limit: RESULT_LIMIT,
    });
    if (!Array.isArray(hits.knowledge_base_ids) || hits.knowledge_base_ids.length !== 1 ||
        hits.knowledge_base_ids[0] !== DEMOFEED_PRODUCT_KB_ID || !Array.isArray(hits.results) ||
        hits.results.length >= RESULT_LIMIT) return null;
    const candidates = hits.results.map(asObj).filter((hit) => validId(hit.knowledge_id) &&
      validId(hit.chunk_id) && hit.knowledge_base_id === DEMOFEED_PRODUCT_KB_ID &&
      hit.chunk_type === "text" && hit.chunk_index === 0 && archiveTitle(hit.knowledge_title) &&
      hit.knowledge_filename === hit.knowledge_title && archiveHeader(hit.content, sku));
    if (candidates.length !== 1 || archiveHeader(candidates[0].content, sku)?.officialUrl !== officialUrl) return null;
    const hit = candidates[0];
    const doc = await mcp.call("read_document", { knowledge_id: hit.knowledge_id, offset: 0, limit: 1 });
    const meta = asObj(doc.document);
    if (doc.knowledge_base_id !== DEMOFEED_PRODUCT_KB_ID || doc.knowledge_id !== hit.knowledge_id ||
        meta.id !== hit.knowledge_id || meta.title !== hit.knowledge_title || meta.file_name !== hit.knowledge_title ||
        meta.file_type !== "md" || meta.parse_status !== "completed" || !Array.isArray(doc.chunks) ||
        doc.chunks.length !== 1) return null;
    const chunk = asObj(doc.chunks[0]);
    if (chunk.chunk_id !== hit.chunk_id || chunk.knowledge_id !== hit.knowledge_id ||
        chunk.knowledge_base !== DEMOFEED_PRODUCT_KB_ID || chunk.chunk_type !== "text" || chunk.chunk_index !== 0) return null;
    const header = archiveHeader(chunk.content, sku);
    if (!header || header.officialUrl !== officialUrl) return null;
    return {
      source: "demofeed-kb-b",
      knowledgeBaseId: DEMOFEED_PRODUCT_KB_ID,
      documentId: hit.knowledge_id as string,
      documentTitle: hit.knowledge_title as string,
      sku,
      officialUrl,
      checkedAt: new Date().toISOString(),
      archiveCheckedDate: header.archiveCheckedDate,
    };
  } catch {
    return null;
  }
}
