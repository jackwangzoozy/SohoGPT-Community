/**
 * 三个标题里实际发哪一个（0112）。
 *
 * 以前固定发 subjects[0]，另外两个质检完就丢掉：既浪费，也让「哪种标题回复率高」
 * 这件事永远没有数据。现在按客户稳定轮换。
 *
 * 为什么用收件地址的哈希，而不是计数器：
 * - 计数器要落库或读历史，并发下会跳号，重写一封会重新分配；
 * - 哈希对同一个客户永远给同一个结果，重写、重新生成、换任务都不会换标题，
 *   不会出现「同一线索换个标题再发一次」被当成新邮件的情况；
 * - 三个标题在客户量足够时天然接近均分，不需要维护配额表。
 *
 * 分配只决定「发哪一个」，不改变 `subjects` 数组本身：质检仍按三个标题一起比较重复度。
 */

/** FNV-1a 32 位。够用且不依赖 node:crypto，浏览器和测试里都能直接跑。 */
function hash32(text: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * 这封信该用第几个标题。key 传收件地址（小写），空的时候调用方传公司名兜底。
 * 越界一律回落到 0，不让脏数据把信写成没有标题。
 */
export function subjectVariantIndex(key: string, count: number) {
  if (!Number.isFinite(count) || count <= 0) return 0;
  const list = Math.floor(count);
  const seed = String(key ?? "").trim().toLowerCase();
  if (!seed) return 0;
  return hash32(seed) % list;
}

/** 取标题：优先用指定序号，序号越界或标题为空时退回第一个可用标题。 */
export function pickSubject(subjects: readonly string[], variant: number, fallback = "") {
  const list = subjects.map((s) => String(s ?? "").trim()).filter(Boolean);
  const picked = list[variant];
  return picked || list[0] || fallback;
}

/** 统计和界面上的名字。0/1/2 之外的历史数据（老信默认 0）按「未分组」算。 */
export function subjectVariantLabel(variant: number) {
  return variant >= 0 && variant <= 2 ? `第 ${variant + 1} 个标题` : "未分组";
}
