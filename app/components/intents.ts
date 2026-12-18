"use client";

/**
 * 跨页面“意图”：命令面板在任意页面发出，目标页面挂载后（或已挂载时）消费。
 * 用 sessionStorage + 自定义事件，不经过 URL，也不需要改任何接口。
 */
export type Intent =
  | { type: "new-chat"; companyId?: string }
  | { type: "open-chat"; id: string }
  | { type: "add-customer" }
  /** 首页/Sidebar 的「添加第一家公司」：走对话式建档，不跳设置页 */
  | { type: "onboard-company" };

const KEY = "sohobot:intent";
const EVENT = "sohobot:intent";

export function sendIntent(i: Intent) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(i));
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new Event(EVENT));
}

/** 取出并清除一个指定类型的意图；类型不符则保留给别的页面 */
export function takeIntent<T extends Intent["type"]>(types: T[]): Extract<Intent, { type: T }> | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const i = JSON.parse(raw) as Intent;
    if (!types.includes(i.type as T)) return null;
    sessionStorage.removeItem(KEY);
    return i as Extract<Intent, { type: T }>;
  } catch {
    return null;
  }
}

export function onIntent(fn: () => void) {
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
}

const CONVERSATIONS_EVENT = "sohobot:conversations-changed";

export function notifyConversationsChanged() {
  window.dispatchEvent(new Event(CONVERSATIONS_EVENT));
}

export function onConversationsChanged(fn: () => void) {
  window.addEventListener(CONVERSATIONS_EVENT, fn);
  return () => window.removeEventListener(CONVERSATIONS_EVENT, fn);
}
