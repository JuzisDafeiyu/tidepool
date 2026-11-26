// @ts-check
/**
 * `[表情:关键词]` 标记的统一解析（等价搬自旧栈 `src/stickers/mark.ts`）
 *
 * 聊天、主动消息、群里接话都走同一个出口；**先剥标记、再切段发送**——
 * 否则「没挑到图」那条路径会把 `[表情:xxx]` 原文漏到他眼前。
 */

/** 取第一个标记及关键词（非全局，配合 match 用） */
export const STICKER_MARKER = /[\[【]\s*表情\s*[:：]\s*([^\]】\n]{1,24}?)\s*[\]】]/;

/** 删除所有标记（全局）：模型偶尔写两个，不能只删第一个 */
const STICKER_MARKER_ALL = /[\[【]\s*表情\s*[:：]\s*([^\]】\n]{1,24}?)\s*[\]】]/g;

/** 没写完的标记（比如被截断成「[表情:显摆」）：宁可多删，也不能漏给他看 */
const STICKER_MARKER_OPEN = /[\[【]\s*表情\s*[:：][^\]】\n]*$/;

/**
 * 去掉全部表情标记
 * 没挑到对应图片时，正文照发，但绝不能让 `[表情:xxx]` 这种原文露出去。
 * @param {string} text
 */
export function stripStickerMarkers(text) {
  return String(text ?? '')
    .replace(STICKER_MARKER_ALL, '')
    .replace(STICKER_MARKER_OPEN, '');
}

/**
 * 取第一个关键词（没有就 null）；给「挑图」那一步用
 * @param {string} text
 * @returns {string|null}
 */
export function parseStickerMark(text) {
  const match = STICKER_MARKER.exec(String(text ?? ''));
  if (!match) return null;
  const word = String(match[1] ?? '').trim();
  return word || null;
}