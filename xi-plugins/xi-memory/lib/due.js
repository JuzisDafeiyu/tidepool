// @ts-check
/**
 * xi-memory 「到点的事」块（followup 巩固）——从旧栈 `src/todo/due.ts` 逐条移植。
 *
 * 设计口径（旧栈注释原话，20261030 用户裁定 A 方案）：
 *   **只注入一块文字，不推送、不主动开口**——到点只是「出现在上下文里」，
 *   提不提由她自己定（可以说、可以不说）。
 *
 * 文案原则：明确「你自己记的，不是他说的」；不写命令句；不写「已逾期 N 天请尽快」。
 */

const DAY_MS = 24 * 60 * 60 * 1_000;
const FOLLOWUP_SNIPPET = 40;

/** followup 的 content 可能是长文，只取第一行 + 截断 */
function snippet(content) {
  const first =
    String(content ?? '')
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? '';
  return first.length > FOLLOWUP_SNIPPET ? `${first.slice(0, FOLLOWUP_SNIPPET)}…` : first;
}

/** 去重：忽略空白后的前 8 字 */
function dedupKey(text) {
  return String(text).replace(/\s/g, '').slice(0, 8);
}

function sameDay(a, b) {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

/** 逾期多少天（0 = 今天到期） */
function daysLate(dueAt, now) {
  const due = new Date(dueAt);
  due.setHours(0, 0, 0, 0);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  return Math.max(0, Math.round((today.getTime() - due.getTime()) / DAY_MS));
}

/**
 * 拼「到点的事」块（纯函数）。todos 先占坑（待办域迁过来时复用），本插件只传 followups。
 * @param {{todos?:Array, followups:Array, now:number, maxItems:number, maxChars:number, windowDays:number}} input
 * @returns {{text:string, usedFollowUpKeys:string[]}}
 */
export function buildDueBlock(input) {
  const now = input.now;
  const windowFloor = now - Math.max(1, input.windowDays ?? 14) * DAY_MS;
  const maxItems = Math.max(1, input.maxItems ?? 3);

  const todos = (input.todos ?? [])
    .filter((item) => Number.isFinite(item.dueAt) && item.dueAt <= now && item.dueAt >= windowFloor)
    .sort((a, b) => a.dueAt - b.dueAt);

  const followups = (input.followups ?? [])
    .filter((item) => Number.isFinite(item.dueAt) && item.dueAt <= now)
    .sort((a, b) => a.dueAt - b.dueAt);

  const todoKeys = new Set(todos.map((item) => dedupKey(item.title)));
  const keptFollowUps = followups.filter((item) => !todoKeys.has(dedupKey(item.content)));

  /**
   * 待办和待跟进混在一起排；两者字段不完全一样（followup 才有 createdAt / key），
   * 所以这里显式标成可选，不然 TS 会把联合类型压成公共部分。
   * @type {Array<{kind: string, at: number, text: string, createdAt?: number, key?: string}>}
   */
  const entries = [
    ...todos.map((item) => ({ kind: 'todo', at: item.dueAt, text: item.title.trim() })),
    ...keptFollowUps.map((item) => ({
      kind: 'followup',
      at: item.dueAt,
      text: snippet(item.content),
      createdAt: item.createdAt,
      key: item.key,
    })),
  ]
    .filter((entry) => entry.text.length > 0)
    .sort((a, b) => a.at - b.at)
    .slice(0, maxItems);

  if (entries.length === 0) return { text: '', usedFollowUpKeys: [] };

  const header = '【到点的事】（我自己记的，不是他说的；提不提、怎么提由我）';
  const lines = [];

  for (const entry of entries) {
    if (entry.kind === 'todo') {
      const when = sameDay(entry.at, now)
        ? '今天到点了'
        : daysLate(entry.at, now) > 0
          ? `到期 ${daysLate(entry.at, now)} 天了`
          : '到点了';
      lines.push(`- 待办：「${entry.text}」——${when}`);
      continue;
    }
    const age = Math.max(0, Math.floor((now - entry.createdAt) / DAY_MS));
    const ageText = age >= 1 ? `（记于 ${age} 天前）` : '（刚记下）';
    lines.push(`- 待跟进：「${entry.text}」——该问一句了${ageText}`);
  }

  const maxChars = Math.max(60, input.maxChars ?? 300);
  let text = `${header}\n${lines.join('\n')}`;
  const allFollowUpKeys = entries
    .filter((entry) => entry.kind === 'followup')
    .map((entry) => entry.key);

  while (text.length > maxChars && lines.length > 1) {
    lines.pop();
    text = `${header}\n${lines.join('\n')}`;
  }
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}…`;

  // 被字长挤掉的 followup 不该被标记成「已问过」
  const kept = lines.join('\n');
  const usedFollowUpKeys = allFollowUpKeys.filter((key) => {
    const entry = entries.find((item) => item.kind === 'followup' && item.key === key);
    return Boolean(entry && kept.includes(entry.text));
  });

  return { text, usedFollowUpKeys };
}
