// @ts-check
/**
 * 「主动找他」的规矩（纯逻辑，不碰模型、不碰网络）
 *
 * 设计见 `md/migrate/空闲时间/空闲时间.md` 第八节。三条铁律：
 *   1. **开口是动作，不是副作用**：只有她调 `message_him` 才算说了；系统不代发、不补话
 *   2. 一段内**不设条数上限**（用户拍板），只防「刚说过同一句」
 *   3. 睡前告知不受免打扰拦；她不说就**不去替她说**
 *
 * 这里只管「该不该发、发什么」，真正发出去由 `index.js` 接 xi-onebot（dry-run 时它自己落盘）。
 */

/** 同一句话多久之内不重复（分钟） */
export const DEDUPE_WINDOW_MIN = 60;
/** 记最近多少条（只防重复，不做限额） */
export const SENT_KEEP = 30;

/** 一句话压平：空白折叠、去首尾；换行留着（她自己分行是语气） */
export function normalizeLine(text) {
  return String(text ?? '')
    .replace(/[ \t\u3000]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 她说过的话（最近 N 条，进 state.json，重启也认得出重复）。
 * @param {Array<{text?: string, at?: number}>} [rows]
 * @param {{keep?: number}} [o]
 */
export function createSentLog(rows, o = {}) {
  const keep = Math.max(1, Number(o.keep ?? SENT_KEEP));
  /** @type {Array<{text: string, at: number}>} */
  let items = (rows ?? [])
    .filter((row) => typeof row?.text === 'string' && row.text.trim())
    .map((row) => ({ text: String(row.text), at: Number(row.at ?? 0) }))
    .slice(-keep);

  return {
    /** 最近 windowMin 分钟内说过同一句？ */
    seen(text, now = Date.now(), windowMin = DEDUPE_WINDOW_MIN) {
      const line = normalizeLine(text);
      if (!line) return false;
      const since = now - Math.max(1, windowMin) * 60_000;
      return items.some((row) => row.at >= since && normalizeLine(row.text) === line);
    },

    add(text, now = Date.now()) {
      const line = normalizeLine(text);
      if (!line) return;
      items.push({ text: line, at: now });
      if (items.length > keep) items = items.slice(-keep);
    },

    snapshot: () => items.map((row) => ({ ...row })),
    count: () => items.length,
  };
}

/**
 * 这一句能不能发。
 * @param {{text: string, sent: ReturnType<typeof createSentLog>, now?: number, kind?: string}} input
 * @returns {{ok: boolean, reason?: string, text?: string}}
 */
export function judgeMessage(input) {
  const text = normalizeLine(input?.text);
  if (!text) return { ok: false, reason: '要说的话是空的' };
  if (text.length > 2000) return { ok: false, reason: '太长了，说短一点' };
  const now = Number(input?.now ?? Date.now());
  if (input?.sent?.seen?.(text, now)) {
    return { ok: false, reason: `这句 ${DEDUPE_WINDOW_MIN} 分钟前刚说过，别重复` };
  }
  return { ok: true, text };
}

/** 允许分享的图片后缀（只认图，不认别的文件） */
export const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];

/** 单张图上限（字节）：QQ 图片段太大容易断 */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** @param {string} filePath */
export function looksLikeImage(filePath) {
  const text = String(filePath ?? '').toLowerCase();
  return IMAGE_EXTS.some((ext) => text.endsWith(ext));
}

/** 图片的 MIME（给 base64 段用；认不出就当 png） */
export function mimeOf(filePath) {
  const text = String(filePath ?? '').toLowerCase();
  if (text.endsWith('.jpg') || text.endsWith('.jpeg')) return 'image/jpeg';
  if (text.endsWith('.webp')) return 'image/webp';
  if (text.endsWith('.gif')) return 'image/gif';
  return 'image/png';
}

/** 分享时那句说明：空就空着，不替她编 */
export function normalizeCaption(text, max = 200) {
  const line = normalizeLine(text);
  if (!line) return '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}