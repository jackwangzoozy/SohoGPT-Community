/**
 * actor 输入 schema 的校验与“转函数参数提示”。
 *
 * 平台的 input schema 是 JSON Schema 的一个子集（type/properties/required/enum/minimum/maximum/
 * minItems/maxItems/pattern/minLength/maxLength/items/default/prefill/editor）。这里只实现这个子集：
 * 目的不是做完整的 JSON Schema 引擎，而是在花钱之前拦住模型最常犯的错（漏必填、类型不对、
 * 编造字段、超出范围），并把错误写成模型能照着改的中文。
 */

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

export type Issue = { path: string; message: string };
export type Validation = { ok: true; value: Json } | { ok: false; issues: Issue[] };

const typeOf = (v: unknown) =>
  v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;
const CN: Record<string, string> = {
  string: "字符串", integer: "整数", number: "数字", boolean: "布尔值", array: "数组", object: "对象", null: "null",
};
const show = (v: unknown) => {
  const s = JSON.stringify(v);
  return s && s.length > 60 ? `${s.slice(0, 57)}…` : s;
};

function lev(a: string, b: string) {
  const m = a.length;
  const n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array<number>(n).fill(0)]);
  for (let j = 1; j <= n; j++) d[0]![j] = j;
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m]![n]!;
}
function closest(key: string, names: string[]) {
  let best = "";
  let score = Infinity;
  for (const n of names) {
    const d = lev(key.toLowerCase(), n.toLowerCase());
    if (d < score) {
      score = d;
      best = n;
    }
  }
  return score <= Math.max(2, Math.floor(key.length / 3)) ? best : "";
}

function check(schema: Json, v: unknown, path: string, issues: Issue[]) {
  const want = typeof schema.type === "string" ? schema.type : Array.isArray(schema.type) ? (schema.type as string[]) : null;
  const wants = want == null ? [] : Array.isArray(want) ? want : [want];
  const got = typeOf(v);
  if (v === null && (schema.nullable === true || wants.includes("null"))) return;
  if (wants.length) {
    const okType = wants.some((w) => w === got || (w === "number" && got === "integer"));
    if (!okType) {
      issues.push({ path, message: `应为${wants.map((w) => CN[w] ?? w).join("或")}，收到${CN[got] ?? got} ${show(v)}` });
      return;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => e === v)) {
    const opts = (schema.enum as unknown[]).slice(0, 12).map((e) => JSON.stringify(e)).join(", ");
    issues.push({ path, message: `只能取 ${opts}${(schema.enum as unknown[]).length > 12 ? " …" : ""}，收到 ${show(v)}` });
  }
  if (typeof v === "number") {
    if (typeof schema.minimum === "number" && v < schema.minimum) issues.push({ path, message: `不能小于 ${schema.minimum}，收到 ${v}` });
    if (typeof schema.maximum === "number" && v > schema.maximum) issues.push({ path, message: `不能大于 ${schema.maximum}，收到 ${v}` });
  }
  if (typeof v === "string") {
    if (typeof schema.minLength === "number" && v.length < schema.minLength) issues.push({ path, message: `长度至少 ${schema.minLength}` });
    if (typeof schema.maxLength === "number" && v.length > schema.maxLength) issues.push({ path, message: `长度不能超过 ${schema.maxLength}` });
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(v)) issues.push({ path, message: `格式不符合 /${schema.pattern}/，收到 ${show(v)}` });
      } catch {
        /* schema 自带的正则写错了，不怪模型 */
      }
    }
  }
  if (Array.isArray(v)) {
    if (typeof schema.minItems === "number" && v.length < schema.minItems) issues.push({ path, message: `至少要 ${schema.minItems} 项，收到 ${v.length} 项` });
    if (typeof schema.maxItems === "number" && v.length > schema.maxItems) issues.push({ path, message: `最多 ${schema.maxItems} 项，收到 ${v.length} 项` });
    const items = obj(schema.items);
    // 平台的“URL 列表”编辑器：元素是 {url} 或字符串都接受，但必须是 http(s) 地址
    if (schema.editor === "requestListSources") {
      v.forEach((it, i) => {
        const url = typeof it === "string" ? it : typeof obj(it).url === "string" ? String(obj(it).url) : "";
        if (!/^https?:\/\/[^\s]+\.[^\s]+/.test(url)) issues.push({ path: `${path}[${i}]`, message: `应为 {"url":"https://…"}，收到 ${show(it)}` });
      });
    } else if (schema.editor === "stringList" && !items.type) {
      v.forEach((it, i) => typeof it !== "string" && issues.push({ path: `${path}[${i}]`, message: `应为字符串，收到 ${show(it)}` }));
    } else if (Object.keys(items).length) {
      v.forEach((it, i) => check(items, it, `${path}[${i}]`, issues));
    }
  }
  if (got === "object" && schema.properties) checkObject(schema, obj(v), path, issues, false);
}

function checkObject(schema: Json, v: Json, path: string, issues: Issue[], strictUnknown: boolean) {
  const props = obj(schema.properties);
  const names = Object.keys(props);
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  for (const r of required) {
    const val = v[r];
    if (val === undefined || val === null || val === "" || (Array.isArray(val) && val.length === 0 && props[r] && obj(props[r]).type === "array")) {
      if (obj(props[r]).default !== undefined && (val === undefined || val === null)) continue; // 平台会补默认值
      issues.push({ path: join(path, r), message: `必填字段缺失（${hintOf(obj(props[r]))}）` });
    }
  }
  for (const [k, val] of Object.entries(v)) {
    if (!(k in props)) {
      if (strictUnknown && schema.additionalProperties !== true) {
        const near = closest(k, names);
        issues.push({ path: join(path, k), message: `不是该 actor 的字段${near ? `，是否想用 ${near}？` : ""}` });
      }
      continue;
    }
    if (val === undefined) continue;
    check(obj(props[k]), val, join(path, k), issues);
  }
}

const join = (p: string, k: string) => (p ? `${p}.${k}` : k);

/** 一句话描述字段期望的形状，例如 “字符串数组，例如 ["coffee shop"]” */
export function hintOf(p: Json): string {
  const t = typeof p.type === "string" ? p.type : "";
  let h = CN[t] ?? (t || "任意");
  if (t === "array") {
    const it = obj(p.items);
    if (p.editor === "requestListSources") h = `URL 列表，元素形如 {"url":"https://…"}`;
    else if (it.type || p.editor === "stringList") h = `${CN[String(it.type || "string")] ?? "字符串"}数组`;
  }
  if (Array.isArray(p.enum)) h += `，可选 ${(p.enum as unknown[]).slice(0, 8).map((e) => JSON.stringify(e)).join("/")}`;
  const ex = p.prefill ?? p.example;
  if (ex !== undefined) h += `，例如 ${show(ex)}`;
  return h;
}

/**
 * 校验 input。schema 为 null（actor 没声明 schema）时只要求是对象。
 * strictUnknown：模型编造的字段算错误（并提示最接近的真实字段名）。
 */
export function validateInput(schema: Json | null, input: unknown, strictUnknown = true): Validation {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, issues: [{ path: "input", message: `应为 JSON 对象，收到 ${typeOf(input)}` }] };
  }
  if (!schema) return { ok: true, value: input as Json };
  const issues: Issue[] = [];
  checkObject(schema, input as Json, "", issues, strictUnknown);
  return issues.length ? { ok: false, issues: issues.slice(0, 20) } : { ok: true, value: input as Json };
}

/** 把校验问题写成一段模型能直接照着改的文字 */
export function describeIssues(issues: Issue[]): string {
  return `输入不符合该 actor 的 schema（${issues.length} 处），请按提示修正后重新调用：\n${issues.map((i) => `- ${i.path}：${i.message}`).join("\n")}`;
}

const strip = (t: unknown, n: number) =>
  typeof t === "string" ? t.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim().slice(0, n) : undefined;

export type ParamHint = {
  name: string;
  type: string;
  required: boolean;
  description?: string;
  enum?: unknown[];
  default?: unknown;
  example?: unknown;
  minimum?: number;
  maximum?: number;
};

/**
 * schema → 函数参数提示（OpenAI function parameters 形状），给模型生成 call_actor 的 input。
 * 描述截短、隐藏 isSecret 字段；字段太多时先放必填和常用的。
 */
export function schemaToParams(schema: Json | null, maxFields = 30): { parameters: Json; fields: ParamHint[]; omitted: number } {
  if (!schema) return { parameters: { type: "object", properties: {} }, fields: [], omitted: 0 };
  const props = obj(schema.properties);
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const all = Object.entries(props).filter(([, p]) => obj(p).isSecret !== true);
  all.sort(([a], [b]) => Number(required.has(b)) - Number(required.has(a)));
  const picked = all.slice(0, maxFields);
  const fields: ParamHint[] = picked.map(([name, raw]) => {
    const p = obj(raw);
    const f: ParamHint = { name, type: hintOf(p), required: required.has(name) };
    const d = strip(p.description, 140) || strip(p.title, 80);
    if (d) f.description = d;
    if (Array.isArray(p.enum)) f.enum = (p.enum as unknown[]).slice(0, 20);
    if (p.default !== undefined) f.default = p.default;
    if (p.prefill !== undefined || p.example !== undefined) f.example = p.prefill ?? p.example;
    if (typeof p.minimum === "number") f.minimum = p.minimum;
    if (typeof p.maximum === "number") f.maximum = p.maximum;
    return f;
  });
  const properties: Json = {};
  for (const [name, raw] of picked) {
    const p = obj(raw);
    const out: Json = {};
    for (const k of ["type", "enum", "minimum", "maximum", "minItems", "maxItems", "default", "items"]) if (p[k] !== undefined) out[k] = p[k];
    const d = strip(p.description, 140) || strip(p.title, 80);
    if (d) out.description = d;
    properties[name] = out;
  }
  return {
    parameters: { type: "object", properties, required: picked.map(([n]) => n).filter((n) => required.has(n)) },
    fields,
    omitted: all.length - picked.length,
  };
}

/** 稳定序列化（键排序），用于判断“相同参数最近是否跑过” */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as Json).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Json)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}
