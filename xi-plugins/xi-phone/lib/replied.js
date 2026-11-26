// @ts-check
/**
 * 回过哪些消息（防止同一条反复回）—— 照旧栈 `src/phone/replied.ts` 等价搬迁。
 *
 * 只存页面指纹的哈希（隐私）；拿不准就不拦；不硬拦死（again=true 可再发）。
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readJsonFile, writeJsonAtomic } from './util.js';

const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;

/** UI 上这些词是按钮 / 通用文字，放进指纹会让不同目标撞在一起 */
const IGNORED_TEXTS = new Set([
  '发送', '回复', '发布', '提交', '取消', '确定', '完成', '点赞', '关注', '分享',
  '收藏', '举报', '评论', '更多', '返回',
]);

const INPUT_ID_PATTERN = /(edit|input|search_?box|search_?et|comment_?et|textfield|textarea)/i;
const MIN_ANCHOR_LENGTH = 5;
const MIN_FINGERPRINT_LENGTH = 8;

/**
 * @param {any} element
 * @returns {boolean}
 */
function isInputElement(element) {
  if (element.editable) return true;
  if (element.hint.trim()) return true;
  return INPUT_ID_PATTERN.test(element.id) || INPUT_ID_PATTERN.test(element.cls);
}

/**
 * 这一屏对应的「正在回复的目标」指纹
 * @param {any} screen
 * @param {(pkg:string)=>unknown} platformOf 只要返回真值就说明「这是社交 App」
 * @returns {string | null}
 */
export function targetFingerprint(screen, platformOf) {
  if (!platformOf(screen.packageName)) return null;

  const texts = [
    ...new Set(
      screen.elements
        .filter((/** @type {any} */ element) => !isInputElement(element))
        .map((/** @type {any} */ element) => normalize(element.text || element.desc))
        .filter((/** @type {string} */ text) => text.length >= 2 && !IGNORED_TEXTS.has(text)),
    ),
  ];

  if (texts.length === 0) return null;

  const picked = texts.sort((a, b) => b.length - a.length).slice(0, 3);

  const anchor = picked[0] ?? '';
  if (anchor.length < MIN_ANCHOR_LENGTH) return null;
  if (picked.join('').length < MIN_FINGERPRINT_LENGTH) return null;

  return `${screen.packageName}|${screen.activity}|${picked.join('|')}`;
}

/**
 * @param {string} fingerprint
 * @returns {string}
 */
export function fingerprintHash(fingerprint) {
  return createHash('sha256').update(fingerprint).digest('hex').slice(0, 16);
}

/**
 * @param {string} value
 * @returns {string}
 */
function normalize(value) {
  return value
    .replace(/[\s\u00a0]+/g, '')
    .replace(/[0-9]+/g, '')
    .replace(/[，。！？、,.!?~～:：;；"'“”‘’()（）[\]【】·—…]/g, '')
    .trim();
}

/**
 * 建一个「回过哪些」实例
 * @param {string} dataRoot
 */
export function createRepliedStore(dataRoot) {
  const statePath = join(dataRoot, 'phone-replies.json');
  /** @type {Map<string, number>} */
  const replied = new Map();
  let loaded = false;
  /** @type {Promise<void> | null} */
  let loading = null;

  async function load() {
    if (loaded) return;
    if (loading) return loading;

    loading = (async () => {
      try {
        const parsed = /** @type {Record<string, unknown> | null} */ (await readJsonFile(statePath));
        for (const [hash, value] of Object.entries(parsed ?? {})) {
          if (typeof value === 'number' && Number.isFinite(value)) {
            replied.set(hash, Math.max(replied.get(hash) ?? 0, value));
          }
        }
      } catch {
        // 首次运行 / 文件坏了：从空开始
      } finally {
        loaded = true;
        loading = null;
      }
    })();

    return loading;
  }

  function prune(now = Date.now()) {
    for (const [hash, at] of replied) {
      if (now - at > TTL_MS) replied.delete(hash);
    }
    if (replied.size <= MAX_ENTRIES) return;

    const ordered = [...replied.entries()].sort((a, b) => a[1] - b[1]);
    for (const [hash] of ordered.slice(0, replied.size - MAX_ENTRIES)) replied.delete(hash);
  }

  async function persist() {
    try {
      prune();
      await writeJsonAtomic(statePath, Object.fromEntries(replied));
    } catch {
      // 记不住不影响回消息
    }
  }

  return {
    /**
     * 24 小时内回过这一条没有
     * @param {string} fingerprint
     * @param {number} [at]
     * @returns {Promise<boolean>}
     */
    async hasReplied(fingerprint, at = Date.now()) {
      await load();
      const hash = fingerprintHash(fingerprint);
      const last = replied.get(hash);
      if (!last) return false;
      if (at - last > TTL_MS) {
        replied.delete(hash);
        return false;
      }
      return true;
    },

    /**
     * 记一笔「这条回过了」
     * @param {string} fingerprint
     * @param {number} [at]
     */
    noteReplied(fingerprint, at = Date.now()) {
      const hash = fingerprintHash(fingerprint);
      replied.set(hash, at);
      void load()
        .then(persist)
        .catch(() => undefined);
    },
  };
}