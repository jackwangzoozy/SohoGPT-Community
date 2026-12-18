/**
 * SohoGPT2.0 回信的确定性分类。优先级按测试集里的难例：
 * 退信先于自动回复，询价先于暂缓，退订必须是明确的列表或数据删除，而不是“别再推销这一次”。
 * 生产环境的规则回退仍是 classifyByRules；这里用来对照预期标签。
 */
export const FIXTURE_INTENTS = [
  "inquiry",
  "interested",
  "not_now",
  "reject",
  "unsubscribe",
  "auto_reply",
  "bounce",
  "other",
] as const;

export type FixtureIntent = (typeof FIXTURE_INTENTS)[number];

const BOUNCE =
  /delivery (?:status notification \(failure\)|failed|has failed)|could not be delivered|was not delivered|was undeliverable|undeliverable:|user unknown|recipient address rejected|mailbox disabled|does not exist|could not be found|connection refused|over quota|exceeded its storage quota|550 |554 /i;
const AUTO =
  /automatic reply|auto-?reply|auto-response|automated (?:acknowledgement|acknowledgment|message|response)|generated automatically|out of office|away from the office|annual leave|parental leave|not being monitored|will not read messages|this mailbox is not being monitored|replies to this address are not monitored/i;
const UNSUB =
  /unsubscribe|opt me out|opt[\s-]?out|remove me|remove our company|mailing (?:list|database)|withdraw my details|erase my personal data|object to further direct marketing|do not send further promotional|no more outreach/i;
const INQUIRY = /\bquote\b|quotation|\bpricing\b|\bprices\b|price list|unit price|\bmoq\b|\bfob\b|\bcif\b|\bexw\b|sample cost|sample charges/i;
const LATER =
  /maybe later|not now|next quarter|not this month|already closed|contact me again in|check back|no budget remaining|not at present|paused all|frozen new orders|after eid|after our new fiscal|end of summer|won'?t evaluate any new|reach out after|in january|until at least february|in november|\bin q4\b|six months/i;
const REJECT =
  /not interested|no,? thanks|do not have any interest|stop pitching|no opportunity|we will pass|won'?t reconsider|do not need a fourth|not looking for external|don'?t contact me again|not interested in (?:sourcing|changing)|decided against|we(?:'ll| will) pass/i;
const INTEREST =
  /catalogue|catalog|arrange a (?:short )?call|specifications?|product photos|test reports|certification|could fit|open to learning|exploring|technical sheets|lead times|private-label|20-minute call/i;

export function classifyDeterministic(text: string): FixtureIntent {
  const blob = text.slice(0, 4000);
  if (BOUNCE.test(blob)) return "bounce";
  if (AUTO.test(blob)) return "auto_reply";
  if (UNSUB.test(blob)) return "unsubscribe";
  const priceText = blob.replace(/no need for a quotation[^.]*/gi, "");
  if (INQUIRY.test(priceText)) return "inquiry";
  if (LATER.test(blob)) return "not_now";
  if (REJECT.test(blob)) return "reject";
  if (INTEREST.test(blob)) return "interested";
  return "other";
}
