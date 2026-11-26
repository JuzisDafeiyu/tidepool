// @ts-check
/**
 * xi-memory 的记忆提取清洗逻辑（从旧栈 `src/memory/extractor.ts` 逐条移植，纯函数）。
 *
 * 只负责：把模型吐出来的 JSON（可能带 Markdown 代码块、字段名/类型写歪）宽松解析、
 * 归一化成能落库的记忆条目。不负责调模型。
 */

const VALID_TYPES = ['fact', 'preference', 'event', 'plan', 'profile', 'followup', 'opinion'];
const MAX_KEY_LENGTH = 40;
const MAX_CONTENT_LENGTH = 200;

function pickString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function toNumber(value) {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : undefined;
}

function toBool(value) {
  if (value === true) return true;
  if (typeof value !== 'string') return undefined;
  const text = value.trim().toLowerCase();
  return ['true', '1', 'yes', '是', '里程碑'].includes(text) ? true : undefined;
}

function toStringArray(value) {
  if (Array.isArray(value)) {
    const items = value.map((item) => String(item).trim()).filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  if (typeof value === 'string') {
    const items = value.split(/[,，、\s]+/).map((item) => item.trim()).filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

function normalizeType(raw) {
  const value = pickString(raw).toLowerCase().replace(/[\s-]/g, '_');
  const aliases = {
    fact: 'fact', 事实: 'fact',
    preference: 'preference', prefer: 'preference', 偏好: 'preference', 喜好: 'preference',
    event: 'event', 事件: 'event',
    plan: 'plan', 计划: 'plan', 打算: 'plan',
    profile: 'profile', 身份: 'profile', 资料: 'profile',
    followup: 'followup', follow_up: 'followup', 待跟进: 'followup', 跟进: 'followup',
    opinion: 'opinion', view: 'opinion', stance: 'opinion', 观点: 'opinion', 看法: 'opinion', 立场: 'opinion', 好恶: 'opinion',
  };
  return aliases[value] ?? 'fact';
}

function normalizeVisibility(raw) {
  const value = pickString(raw).toLowerCase();
  if (!value) return undefined;
  if (['group', 'public', '群', '群里', '公开'].includes(value)) return 'group';
  if (['private', 'secret', '私', '私聊', '私人'].includes(value)) return 'private';
  return undefined;
}

function normalizeSourceType(raw) {
  const value = pickString(raw).toLowerCase();
  if (!value) return undefined;
  if (['user', 'owner', 'he', 'him', '他', '橘子', '他说'].includes(value)) return 'user';
  if (['assistant', 'self', 'she', 'her', '她', '我说', '自己'].includes(value)) return 'assistant';
  if (['inferred', 'guess', '推测', '推断', '猜测'].includes(value)) return 'inferred';
  return undefined;
}

function parseEventTime(raw) {
  if (typeof raw !== 'string') return undefined;
  const parsed = new Date(raw.trim());
  return Number.isFinite(parsed.getTime()) ? parsed : undefined;
}

function extractMemoryList(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== 'object') return null;
  for (const key of ['memories', 'items', 'data', 'results', 'list']) {
    if (Array.isArray(raw[key])) return raw[key];
  }
  return null;
}

function normalizeRawMemory(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const key = pickString(raw.key ?? raw.topic ?? raw.subject ?? raw.name);
  const content = pickString(raw.content ?? raw.text ?? raw.value ?? raw.memory ?? raw.summary);
  if (!key || !content) return null;
  return {
    key,
    content,
    type: normalizeType(raw.type ?? raw.category),
    importance: toNumber(raw.importance ?? raw.score) ?? 3,
    tags: toStringArray(raw.tags ?? raw.labels),
    dueAfterHours: toNumber(raw.dueAfterHours ?? raw.due_after_hours ?? raw.hours),
    milestone: toBool(raw.milestone ?? raw.isMilestone ?? raw.is_milestone),
    supersedes: toStringArray(raw.supersedes ?? raw.replaces ?? raw.supersede),
    relatedKeys: toStringArray(raw.relatedKeys ?? raw.related ?? raw.related_keys),
    unverified: toBool(raw.unverified ?? raw.fromWeb ?? raw.from_web ?? raw.unconfirmed),
    source: pickString(raw.source ?? raw.quote ?? raw.original ?? raw.said) || undefined,
    sourceType: normalizeSourceType(raw.sourceType ?? raw.source_type ?? raw.speaker),
    visibility: normalizeVisibility(raw.visibility ?? raw.visible ?? raw.scope),
    eventTime: parseEventTime(raw.eventTime ?? raw.event_time ?? raw.when),
    place: pickString(raw.place ?? raw.location ?? raw.where) || undefined,
  };
}

/** 最终清洗：长度截断、importance 夹到 1~5、followup 算 dueAt、可见性兜底 */
function normalizeMemory(raw, now = new Date()) {
  const key = (raw.key ?? '').trim().slice(0, MAX_KEY_LENGTH);
  const content = (raw.content ?? '').trim().slice(0, MAX_CONTENT_LENGTH);
  if (!key || !content) return null;

  const type = VALID_TYPES.includes(raw.type) ? raw.type : 'fact';
  const importance = Math.min(5, Math.max(1, Math.round(raw.importance ?? 3)));
  const dueAt =
    type === 'followup'
      ? new Date(now.getTime() + (raw.dueAfterHours ?? 24) * 3_600_000)
      : undefined;

  return {
    key,
    content,
    type,
    importance,
    tags: (raw.tags ?? []).map((tag) => tag.trim()).filter(Boolean).slice(0, 5),
    dueAt,
    milestone: raw.milestone === true ? true : undefined,
    supersedes: raw.supersedes?.map((item) => item.trim()).filter(Boolean).slice(0, 2) || undefined,
    relatedKeys: raw.relatedKeys?.map((item) => item.trim()).filter(Boolean).slice(0, 3) || undefined,
    trust: raw.unverified === true ? 'unverified' : 'high',
    source: raw.source?.trim().slice(0, 200) || undefined,
    sourceType: raw.sourceType ?? 'user',
    visibility: raw.visibility ?? (type === 'opinion' ? 'group' : 'private'),
    eventTime: raw.eventTime instanceof Date ? raw.eventTime : undefined,
    place: raw.place?.trim().slice(0, 40) || undefined,
  };
}

/** 从模型吐的任意 JSON 文本里抠出记忆条目数组（最宽松入口） */
export function parseMemoriesFromText(text) {
  const cleaned = String(text ?? '').replace(/```(?:json)?/gi, '').trim();
  if (!cleaned) return [];

  let parsed = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    for (const [open, close] of [['{', '}'], ['[', ']']]) {
      const start = cleaned.indexOf(open);
      const end = cleaned.lastIndexOf(close);
      if (start < 0 || end <= start) continue;
      try {
        parsed = JSON.parse(cleaned.slice(start, end + 1));
        break;
      } catch {
        /* 换下一种 */
      }
    }
  }
  if (parsed == null) return [];

  const list = extractMemoryList(parsed);
  if (!list) return [];

  const now = new Date();
  return list
    .map(normalizeRawMemory)
    .filter((item) => item !== null)
    .map((item) => normalizeMemory(item, now))
    .filter((item) => item !== null);
}
