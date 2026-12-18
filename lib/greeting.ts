/** 问候只用名。阿拉伯名字里的冠词和父名成分不当成名。 */
const PARTICLE = /^(?:al|el|bin|ibn|bint|abu|abd|abdul|abdoul)$/i;
const PARTICLE_PREFIX = /^(?:al|el|bin|ibn|bint|abu|abd|abdul)[-'’]/i;

export function greetingName(full: string): string {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "there";
  for (const part of parts) {
    const bare = part.replace(/^[^A-Za-z\u0600-\u06FF]+|[^A-Za-z\u0600-\u06FF]+$/g, "");
    if (!bare) continue;
    const head = bare.split(/[-'’]/)[0] || bare;
    if (PARTICLE.test(head) || PARTICLE_PREFIX.test(bare)) continue;
    return bare;
  }
  const last = parts[parts.length - 1]!.replace(/^[^A-Za-z\u0600-\u06FF]+|[^A-Za-z\u0600-\u06FF]+$/g, "");
  return last || "there";
}

/** 模型写成 Hi 全名 时，改成 Hi 名。 */
export function rewriteGreeting(body: string, fullName: string): string {
  const first = greetingName(fullName);
  const name = fullName.trim();
  if (!name || first === "there" || first.toLowerCase() === name.toLowerCase()) return body;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return body.replace(new RegExp(`(\\bHi\\s+)${escaped}\\b`, "i"), `$1${first}`);
}
