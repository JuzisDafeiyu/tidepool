// @ts-check
/**
 * 会话滚动的交接块 / 旧会话召回（纯函数，不碰宿主）
 *
 * Phase 1 只做两件事：
 *   1. 把「上一段」折成一段**结构化交接**（给新会话第一条注入用）；
 *   2. 把旧会话的搜索结果折成人话（`recall_past` 工具用）。
 *
 * 设计原则（B 方案）：
 *   - 交接只负责「接得上」，不假装全记得：明确写这是之前、不是现在；
 *   - 一定带源会话 id 和 `recall_past` 提示，摘要没写到的能自己翻；
 *   - 旧会话原话永远不删。
 */

/** 截断，保留可辨认的开头 */
export function clip(text, max = 100) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  const n = Math.max(8, Number(max) || 100);
  return clean.length > n ? `${clean.slice(0, n)}…` : clean;
}

/** 有意义的短句（过滤空、纯标点） */
const useful = (text) => {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > 0 && /[\p{L}\p{N}]/u.test(clean);
};

/** 本地时间 HH:MM（给交接里的短时间） */
function hhmm(at) {
  const d = new Date(Number(at) || Date.now());
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function dateText(at) {
  const d = new Date(Number(at) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 交接块。
 *
 * @param {{
 *   previous?: {id?: string, title?: string, createdAt?: number} | null,
 *   recent?: Array<{role?: string, text?: string, at?: number}>,
 *   memory?: string,
 *   openItems?: string[],
 *   selfRecent?: string,
 *   maxChars?: number,
 * }} input
 * @returns {string}
 */
export function buildHandoff(input = {}) {
  const maxChars = Math.max(200, Number(input.maxChars) || 1400);
  const previous = input.previous ?? null;
  const lines = [];

  const prevId = String(previous?.id ?? '').trim();
  const when = previous?.createdAt ? `${dateText(previous.createdAt)} 起` : '上一段';
  const title = String(previous?.title ?? '').trim();
  lines.push(
    `【从上一段接过来的】${prevId ? `${prevId}（${when}${title ? `，标题「${title}」` : ''}）` : when}`,
  );
  lines.push('这是之前的事，不是他现在在跟你说话；不确定就翻旧会话，别编。');

  const recent = (input.recent ?? [])
    .filter((row) => useful(row?.text))
    .slice(-12)
    .map((row) => `${row.role === 'assistant' ? '你' : '他'}：${clip(row.text, 100)}`);
  if (recent.length > 0) {
    lines.push('', '【最后聊到的】', ...recent.map((line) => `- ${line}`));
  }

  if (input.memory && String(input.memory).trim()) {
    lines.push('', '【你本来就知道的事 / 最近的】', String(input.memory).trim());
  }

  const open = (input.openItems ?? []).filter(useful).slice(0, 8);
  if (open.length > 0) {
    lines.push('', '【还没说完 / 答应过的】', ...open.map((line) => `- ${clip(line, 120)}`));
  }

  if (input.selfRecent && String(input.selfRecent).trim()) {
    lines.push('', '【你自己最近的时间】', String(input.selfRecent).trim());
  }

  lines.push(
    '',
    '【想翻原话】',
    '调 `recall_past("关键词")` 去旧会话里找；`recall_past` 会带时间、会话 id 和原话片段。',
  );

  let text = lines.join('\n');
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}…（交接被截断；旧会话还在，用 recall_past 翻）`;
  return text;
}

/**
 * 把 sessionQuery.searchEvents 的命中折成人话。
 *
 * @param {{query?: string, hits?: Array<{sessionId?: string, time?: number, type?: string, snippet?: string}>}} input
 */
export function formatRecall(input = {}) {
  const query = clip(input.query ?? '', 60);
  const hits = (input.hits ?? []).filter((hit) => useful(hit?.snippet)).slice(0, 12);
  if (hits.length === 0) return `旧会话里没找到「${query}」。`;
  const lines = [`旧会话里找到这些（按时间）：`];
  for (const hit of hits) {
    const who = hit.type === 'assistant/message' ? '你' : hit.type === 'user/message' ? '他' : '记录';
    const sid = clip(hit.sessionId ?? '?', 60);
    lines.push(`- ${dateText(hit.time)} ${hhmm(hit.time)} · ${sid} · ${who}：${clip(hit.snippet, 160)}`);
  }
  lines.push('', '以上是旧会话原话片段；要更完整的上下文，再指定会话翻。');
  return lines.join('\n');
}

/**
 * 旧会话 id 是否允许被召回（只碰私聊 / UI 主会话，不碰群、不碰别人的私聊）。
 * @param {string} sessionId
 * @param {number} ownerQq
 */
export function allowedRecallSession(sessionId, ownerQq) {
  const id = String(sessionId ?? '');
  if (!id) return false;
  if (id.startsWith('xi-group-') || id.startsWith('self:') || id.startsWith('subagent')) return false;
  if (id === 'xi-main' || id.startsWith('xi-main:') || id.startsWith('xi-main-')) return true;
  if (id.startsWith('session-')) return true; // dsh UI 会话
  if (ownerQq > 0 && id === `private:${ownerQq}`) return true;
  return false;
}