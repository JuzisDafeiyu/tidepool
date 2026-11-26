// @ts-check
/**
 * 刷手机时的「看过什么 / 这一屏点了几条」记忆
 * 照旧栈 `src/phone/browse.ts` 等价搬迁（模块级状态收进工厂实例）。
 *
 * 只解决两件事：
 *   1. 同一条反复点：当天看过的不再点开第二次（跨轮次、跨重启都记得）；
 *   2. 一屏看完了不往下翻：同一屏点开够多条后提示 / 拦下，逼她 swipe up 翻页。
 *
 * 这里不做「判断这一条好不好看」——那还是模型自己决定。
 */
import { readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { dayKey, writeJsonAtomic } from './util.js';

/** 信息流应用：只有这些应用里才做翻页计数和看过去重 */
const FEED_PACKAGES = new Set(['tv.danmaku.bili', 'com.max.xiaoheihe']);

const MAX_SEEN = 80;
const MAX_SCREENS = 30;
const SCROLL_HINT_AFTER = 2;
const MAX_CONTENT_TAPS = 3;
const KEY_LENGTH = 48;
const MIN_CONTENT_LENGTH = 6;
const LABEL_LENGTH = 60;
const PREFIX_MATCH_MIN = 12;
const PREFIX_MATCH_RATIO = 0.85;
const NEARBY_TITLE_RANGE = 520;

/** 真正是「内容按钮」的文字，不算帖子/视频标题 */
const UI_LABELS = new Set([
  '首页', '推荐', '热门', '直播', '游戏', '影视', '番剧', '动画', '会员', '消息',
  '动态', '我的', '搜索', '返回', '评论', '点赞', '收藏', '分享', '投币', '充电',
  '关注', '已关注', '更多', '发送', '发布', '取消', '确定', '关闭', '播放', '弹幕',
  '设置', '缓存', '下载', '排行', '分区', '频道', '粉丝', '私信', '通知', '投稿',
  '登录', '注册', '签到', '钱包', '客服', '反馈', '帮助', '夜间模式', '青少年模式',
]);

const SKIP_ID_PATTERN =
  /(avatar|author|username|user_?name|nick|icon|tab|nav|button|cover|badge|indicator|titlebar)/i;
const INPUT_ID_PATTERN = /(edit|input|search_?box|search_?et|comment_?et|textfield|textarea)/i;
const INPUT_HINT_PATTERN =
  /(来说点什么|说点什么|写评论|说两句|友善的评论|发表评论|留下你的评论|^搜索|^搜一搜)/;

/** 控件状态文案（无障碍按钮后缀、正在看人数、互动数），都不是帖子标题 */
const CONTROL_TEXT_PATTERNS = [
  /，按钮$|,按钮$/,
  /^\d+(\.\d+)?[万亿wW]?人(正在看|在看)$/,
  /分享.*个分享$/,
  /^(点赞|评论|收藏|投币|转发|分享|播放)[\d.,]*[万亿wW]?(次|个|条)?$/,
];
const TITLE_ID_PATTERN = /(title|headline|subject|summary|desc|content)/i;

/** 平台名（给她看人话，不要给她看包名） */
const PACKAGE_LABEL = {
  'tv.danmaku.bili': 'b 站',
  'com.max.xiaoheihe': '小黑盒',
};

/**
 * @typedef {{key:string,label:string,at:number}} SeenContent
 * @typedef {{lastScreen:any,screenTaps:Map<string,number>,scrollHinted:Set<string>}} BrowseState
 */

/**
 * 建一个「刷手机记忆」实例
 * @param {{dir:string, keepDays:number, now?:()=>number}} options
 */
export function createBrowseStore(options) {
  const now = options.now ?? Date.now;
  /** @type {Map<string, BrowseState>} */
  const sessions = new Map();
  /** @type {Map<string, Map<string, SeenContent>>} 应用 → 标识 → 记录（跨轮次保留） */
  const seenByPackage = new Map();
  let loadedDay = '';
  /** @type {Promise<void> | null} */
  let loading = null;

  const seenFile = (day) => join(options.dir, `browse-seen-${day}.json`);

  async function ensureLoaded(at = now()) {
    const day = dayKey(at);
    if (loadedDay === day) return;
    if (loading) return loading;

    loading = (async () => {
      seenByPackage.clear();
      loadedDay = day;
      let dropped = 0;
      try {
        const raw = await readFile(seenFile(day), 'utf8');
        const parsed = /** @type {Record<string, Record<string, {label?:string, at?:number}>>} */ (
          JSON.parse(raw)
        );
        for (const [packageName, entries] of Object.entries(parsed ?? {})) {
          if (!entries || typeof entries !== 'object') continue;
          /** @type {Map<string, SeenContent>} */
          const map = new Map();
          for (const [key, value] of Object.entries(entries)) {
            if (!key || !value || typeof value !== 'object') continue;
            const label = typeof value.label === 'string' ? value.label : '';
            if (!label) continue;
            if (!isPlausibleSeenLabel(label)) {
              dropped += 1;
              continue;
            }
            const savedAt = typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : 0;
            map.set(key, { key, label, at: savedAt });
          }
          if (map.size > 0) seenByPackage.set(packageName.trim().toLowerCase(), map);
        }
      } catch {
        // 首次运行 / 文件坏了：从空开始
      } finally {
        loading = null;
      }
      if (dropped > 0) await persist();
      void pruneOldFiles(day);
    })();

    return loading;
  }

  async function persist(at = now()) {
    const day = dayKey(at);
    /** @type {Record<string, Record<string, {label:string, at:number}>>} */
    const data = {};
    for (const [packageName, entries] of seenByPackage) {
      if (entries.size === 0) continue;
      /** @type {Record<string, {label:string, at:number}>} */
      const row = {};
      for (const item of entries.values()) row[item.key] = { label: item.label, at: item.at };
      data[packageName] = row;
    }

    try {
      await writeJsonAtomic(seenFile(day), data);
    } catch {
      // 记不住不影响这一次玩手机
    }
  }

  async function pruneOldFiles(today) {
    const keepDays = options.keepDays;
    if (keepDays <= 0) return;
    const threshold = dayKey(now() - keepDays * 24 * 60 * 60 * 1_000);

    try {
      const files = await readdir(options.dir);
      await Promise.all(
        files
          .filter((name) => /^browse-seen-\d{8}\.json$/.test(name))
          .filter((name) => {
            const day = name.slice('browse-seen-'.length, 'browse-seen-'.length + 8);
            return day < threshold && day !== today;
          })
          .map((name) => unlink(join(options.dir, name)).catch(() => undefined)),
      );
    } catch {
      // 目录还不存在
    }
  }

  /** 取某个应用当天的「看过」表 */
  function seenMapOf(packageName) {
    const key = packageName.trim().toLowerCase();
    let map = seenByPackage.get(key);
    if (!map) {
      map = new Map();
      seenByPackage.set(key, map);
    }
    return map;
  }

  return {
    /**
     * 「今天真点开看过的东西」——按时间倒序，给人话
     * @param {{packageName?:string, limit?:number, withinMs?:number}} [opts]
     * @returns {Promise<string[]>}
     */
    async seenLines(opts = {}) {
      await ensureLoaded();

      const limit = Math.min(Math.max(Math.round(opts.limit ?? 8), 1), 20);
      const withinMs = Math.max(0, opts.withinMs ?? 0);
      const at = now();
      const wanted = opts.packageName?.trim().toLowerCase();

      /** @type {Array<{platform:string,label:string,at:number}>} */
      const rows = [];
      for (const [packageName, entries] of seenByPackage) {
        if (wanted && packageName !== wanted) continue;
        for (const item of entries.values()) {
          if (!item.at) continue;
          if (withinMs > 0 && at - item.at > withinMs) continue;
          rows.push({
            platform: PACKAGE_LABEL[packageName] ?? packageName,
            label: item.label,
            at: item.at,
          });
        }
      }

      return rows
        .sort((a, b) => a.at - b.at)
        .slice(-limit)
        .reverse()
        .map((row) => `- ${describeAge(Math.max(0, at - row.at))} · ${row.platform} ·「${row.label}」`);
    },

    /**
     * 某个时间点之后真点开过的内容（原始条目）
     * @param {number} since
     * @param {number} [limit]
     * @returns {Promise<Array<{platform:string,label:string,at:number}>>}
     */
    async recentSeenSince(since, limit = 6) {
      await ensureLoaded();

      /** @type {Array<{platform:string,label:string,at:number}>} */
      const rows = [];
      for (const [packageName, entries] of seenByPackage) {
        for (const item of entries.values()) {
          if (!item.at || item.at < since) continue;
          rows.push({
            platform: PACKAGE_LABEL[packageName] ?? packageName,
            label: item.label,
            at: item.at,
          });
        }
      }

      return rows.sort((a, b) => a.at - b.at).slice(-Math.max(1, limit));
    },

    /** @param {string} sessionId */
    begin(sessionId) {
      sessions.set(sessionId, { lastScreen: null, screenTaps: new Map(), scrollHinted: new Set() });
    },

    /** @param {string} sessionId */
    end(sessionId) {
      sessions.delete(sessionId);
    },

    /**
     * 看一眼屏幕，更新「当前屏」并给出提醒
     * @param {string} sessionId
     * @param {any} screen
     * @returns {Promise<string[]>}
     */
    async trackScreen(sessionId, screen) {
      const state = sessions.get(sessionId);
      if (!state) return [];

      await ensureLoaded();
      state.lastScreen = screen;
      return buildHints(state, seenMapOf(screen.packageName), screen);
    },

    /**
     * 点击前检查：同一条看过没有、这一屏是不是点够了
     * @param {string} sessionId
     * @param {{index?:number,x?:number,y?:number}} tap
     * @param {{force?:boolean}} [opts]
     * @returns {Promise<{blocked:boolean,message?:string,label?:string,screenKey?:string}>}
     */
    async checkTap(sessionId, tap, opts = {}) {
      const state = sessions.get(sessionId);
      const screen = state?.lastScreen;
      if (!state || !screen || !isFeedPackage(screen.packageName)) {
        return { blocked: false };
      }

      const label = findTargetLabel(screen, tap);
      if (!label) return { blocked: false };

      await ensureLoaded();
      const seen = findSeen(seenMapOf(screen.packageName), label);
      if (seen && opts.force !== true) {
        return {
          blocked: true,
          label,
          message:
            `【看过了】「${seen.label}」今天已经看过一遍了，别再点开。` +
            '换一条没看过的；这一屏都看过了就 swipe up（direction 填 up）往下翻，等新内容加载出来再挑。\n' +
            '- 如果只是要评论 / 打字：直接点评论输入框就行，输入框不算点开内容，不会拦；\n' +
            '- 如果确认是标题被截断、认错了（其实没看过这条）：带 force=true 再点这一次。',
        };
      }

      const screenKey = buildScreenKey(screen);
      const taps = state.screenTaps.get(screenKey) ?? 0;
      if (taps >= MAX_CONTENT_TAPS) {
        return {
          blocked: true,
          label,
          screenKey,
          message:
            `【该翻页了】这一屏已经点开过 ${taps} 条了。先别再点这一屏：` +
            '用 phone_act 的 swipe（direction 填 up）往下滑，等新内容加载出来再挑；' +
            '如果只是想退回上一页，用 key back。',
        };
      }

      return { blocked: false, label, screenKey };
    },

    /**
     * 动作完成后登记
     * @param {string} sessionId
     * @param {{kind:string,label?:string,screenKey?:string,direction?:string}} info
     * @param {any} after
     * @returns {Promise<string[]>}
     */
    async noteStep(sessionId, info, after) {
      const state = sessions.get(sessionId);
      if (!state) return [];

      await ensureLoaded();
      const before = state.lastScreen;
      const seenMap = seenMapOf(after.packageName);
      let dirty = false;

      if (info.label && info.screenKey) {
        state.screenTaps.set(info.screenKey, (state.screenTaps.get(info.screenKey) ?? 0) + 1);
        trimScreens(state);
        dirty = rememberContent(seenMap, info.label) || dirty;
      }

      if (
        before &&
        (info.kind === 'tap' || info.kind === 'long_press') &&
        before.activity !== after.activity &&
        isFeedPackage(after.packageName)
      ) {
        const title = findProminentTitle(after);
        if (title) dirty = rememberContent(seenMap, title) || dirty;
      }

      if (dirty) await persist();

      state.lastScreen = after;
      const hints = buildHints(state, seenMap, after);

      if (
        info.kind === 'swipe' &&
        info.direction === 'up' &&
        before &&
        isFeedPackage(after.packageName) &&
        buildScreenKey(before) === buildScreenKey(after)
      ) {
        hints.push(
          '【没翻动】这一滑之后界面没变化：可能已经到底了，或者新内容还在加载。' +
            '先等一会儿再看；确实到底了就换一个入口（首页 / 推荐），别在原地反复滑。',
        );
      }

      return hints;
    },
  };
}

/**
 * 是不是信息流应用（bilibili / 小黑盒）
 * @param {string} packageName
 * @returns {boolean}
 */
export function isFeedPackage(packageName) {
  return FEED_PACKAGES.has(packageName.trim().toLowerCase());
}

/**
 * 距上次多久（人话）
 * @param {number} ms
 * @returns {string}
 */
function describeAge(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `大约 ${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `大约 ${hours} 小时前`;
  return `大约 ${Math.floor(hours / 24)} 天前`;
}

/**
 * 归一化：去空白、去标点、统一大小写
 * @param {string} value
 * @returns {string}
 */
export function normalizeLabel(value) {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[…\.]+$/g, '')
    .replace(/[\[\]【】《》「」『』"'“”‘’()（）<>〈〉·•,，.。!！?？:：;；\-—_/\\|+*~`^%$#@&]/g, '')
    .trim();
}

/**
 * @param {string} label
 * @returns {string}
 */
function contentKey(label) {
  return normalizeLabel(label).slice(0, KEY_LENGTH);
}

/**
 * 是不是输入框 / 搜索框
 * @param {any} element
 * @returns {boolean}
 */
function isInputElement(element) {
  if (element.editable) return true;
  if (element.hint.trim()) return true;
  return INPUT_ID_PATTERN.test(element.id) || INPUT_ID_PATTERN.test(element.cls);
}

/**
 * 是不是像帖子 / 视频标题的内容文字
 * @param {string} value
 * @returns {boolean}
 */
export function isContentText(value) {
  const text = value.trim();
  if (text.length < MIN_CONTENT_LENGTH) return false;
  if (UI_LABELS.has(text)) return false;
  if (INPUT_HINT_PATTERN.test(text)) return false;
  if (CONTROL_TEXT_PATTERNS.some((pattern) => pattern.test(text))) return false;
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(text)) return false;
  if (/^[\d\s.,:：+\-万亿wW%]+$/.test(text)) return false;
  if (/^\d+(\.\d+)?[万亿wW]?(播放|观看|点赞|评论|收藏|粉丝|弹幕|投币|转发)$/.test(text)) return false;
  return /[\u4e00-\u9fa5A-Za-z]/.test(text);
}

/**
 * @param {string} label
 * @returns {boolean}
 */
function isPlausibleSeenLabel(label) {
  const text = label.trim();
  if (text.length < MIN_CONTENT_LENGTH) return false;
  if (UI_LABELS.has(text)) return false;
  if (INPUT_HINT_PATTERN.test(text)) return false;
  return !CONTROL_TEXT_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * @param {any} element
 * @returns {string | null}
 */
function labelOf(element) {
  if (SKIP_ID_PATTERN.test(element.id)) return null;
  if (isInputElement(element)) return null;
  for (const raw of [element.text, element.desc]) {
    if (isContentText(raw)) return raw.trim().slice(0, LABEL_LENGTH);
  }
  return null;
}

/**
 * @param {any} element
 * @returns {boolean}
 */
function isUiControl(element) {
  const text = (element.text || element.desc).trim();
  if (!text) return false;
  if (UI_LABELS.has(text)) return true;
  return /^(返回|关闭|更多|评论|点赞|收藏|分享|发送|发布|关注|已关注|搜索|首页|推荐|刷新|加载)/.test(text);
}

/**
 * @param {any} screen
 * @param {{index?:number,x?:number,y?:number}} tap
 * @returns {any}
 */
function elementAt(screen, tap) {
  if (tap.index !== undefined) {
    return screen.elements.find((/** @type {any} */ item) => item.index === tap.index);
  }
  if (tap.x === undefined || tap.y === undefined) return undefined;

  /** @type {any} */
  let best;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const element of screen.elements) {
    const distance = (element.x - tap.x) ** 2 + (element.y - tap.y) ** 2;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = element;
    }
  }
  return best;
}

/**
 * 从这次点击认出「点的是哪条内容」
 * @param {any} screen
 * @param {{index?:number,x?:number,y?:number}} tap
 * @returns {string | null}
 */
function findTargetLabel(screen, tap) {
  if (screen.elements.some(isInputElement)) return null;

  const element = elementAt(screen, tap);

  if (element) {
    const label = labelOf(element);
    if (label) return label;
    if (isUiControl(element)) return null;
  }

  return findNearbyTitle(screen, tap, element);
}

/**
 * 找点击位置附近最像标题的文字
 * @param {any} screen
 * @param {{x?:number,y?:number}} tap
 * @param {any} [exclude]
 * @returns {string | null}
 */
function findNearbyTitle(screen, tap, exclude) {
  if (tap.x === undefined || tap.y === undefined) return null;

  /** @type {string | null} */
  let best = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const element of screen.elements) {
    if (element === exclude) continue;
    if (SKIP_ID_PATTERN.test(element.id)) continue;

    const label = labelOf(element);
    if (!label) continue;

    const dy = Math.abs(element.y - tap.y);
    const dx = Math.abs(element.x - tap.x);
    if (dy > NEARBY_TITLE_RANGE || dx > screen.width * 0.75) continue;

    const titleLike = TITLE_ID_PATTERN.test(element.id) || TITLE_ID_PATTERN.test(element.cls);
    const score = dy + dx * 0.35 - (titleLike ? 220 : 0);
    if (score < bestScore) {
      bestScore = score;
      best = label;
    }
  }

  return best;
}

/**
 * 新页面顶部最显眼的标题
 * @param {any} screen
 * @returns {string | null}
 */
function findProminentTitle(screen) {
  /** @type {string | null} */
  let best = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const element of screen.elements) {
    if (element.y > screen.height * 0.55) continue;
    if (SKIP_ID_PATTERN.test(element.id)) continue;

    const label = labelOf(element);
    if (!label) continue;

    const titleLike = TITLE_ID_PATTERN.test(element.id) || TITLE_ID_PATTERN.test(element.cls);
    const score = element.y - (titleLike ? 600 : 0) - label.length * 2;
    if (score < bestScore) {
      bestScore = score;
      best = label;
    }
  }

  return best;
}

/**
 * 已经看过没有（精确匹配，或「完整标题 / 截断标题」前缀互认）
 * @param {Map<string, SeenContent>} seen
 * @param {string} label
 * @returns {SeenContent | null}
 */
export function findSeen(seen, label) {
  const key = contentKey(label);
  if (!key) return null;

  const exact = seen.get(key);
  if (exact) return exact;

  for (const item of seen.values()) {
    const shorter = item.key.length <= key.length ? item.key : key;
    const longer = item.key.length <= key.length ? key : item.key;
    if (
      shorter.length >= PREFIX_MATCH_MIN &&
      longer.startsWith(shorter) &&
      shorter.length / longer.length >= PREFIX_MATCH_RATIO
    ) {
      return item;
    }
  }

  return null;
}

/**
 * 记一条看过的内容；已经存在就不重复记
 * @param {Map<string, SeenContent>} seen
 * @param {string} label
 * @returns {boolean}
 */
function rememberContent(seen, label) {
  const key = contentKey(label);
  if (key.length < MIN_CONTENT_LENGTH) return false;

  const existing = findSeen(seen, label);
  if (existing) return false;

  seen.set(key, { key, label: label.trim().slice(0, LABEL_LENGTH), at: Date.now() });

  while (seen.size > MAX_SEEN) {
    const oldest = seen.keys().next().value;
    if (!oldest) break;
    seen.delete(oldest);
  }

  return true;
}

/**
 * 一屏的签名：应用 + Activity + 当前屏上的内容文字
 * @param {any} screen
 * @returns {string}
 */
function buildScreenKey(screen) {
  const content = screen.elements
    .filter((/** @type {any} */ element) => isContentText(element.text || element.desc))
    .map((/** @type {any} */ element) => contentKey(element.text || element.desc))
    .filter(Boolean)
    .slice(0, 24);

  const fallback = screen.elements
    .map((/** @type {any} */ element) => contentKey(element.text || element.desc))
    .filter(Boolean)
    .slice(0, 10);

  return [screen.packageName, screen.activity, ...(content.length > 0 ? content : fallback)].join('|');
}

/**
 * @param {BrowseState} state
 */
function trimScreens(state) {
  while (state.screenTaps.size > MAX_SCREENS) {
    const oldest = state.screenTaps.keys().next().value;
    if (!oldest) break;
    state.screenTaps.delete(oldest);
    state.scrollHinted.delete(oldest);
  }
}

/**
 * @param {BrowseState} state
 * @param {Map<string, SeenContent>} seen
 * @param {any} screen
 * @returns {string[]}
 */
function buildHints(state, seen, screen) {
  if (!isFeedPackage(screen.packageName)) return [];

  /** @type {string[]} */
  const hints = [];

  /** @type {Map<string, {index:number,label:string}>} */
  const visible = new Map();
  for (const element of screen.elements) {
    const raw = element.text || element.desc;
    if (!isContentText(raw)) continue;
    const hit = findSeen(seen, raw);
    if (!hit || visible.has(hit.key)) continue;
    visible.set(hit.key, { index: element.index, label: hit.label });
  }

  if (visible.size >= 2) {
    const list = [...visible.values()]
      .slice(0, 5)
      .map((item) => `[${item.index}]「${item.label}」`)
      .join('、');
    hints.push(
      `【这些已经看过，不要再点】${list}。` +
        '挑这一屏里没看过的；都看过了就 swipe up 往下翻，等新内容加载出来再挑。',
    );
  }

  const screenKey = buildScreenKey(screen);
  const taps = state.screenTaps.get(screenKey) ?? 0;
  if (taps >= SCROLL_HINT_AFTER && !state.scrollHinted.has(screenKey)) {
    state.scrollHinted.add(screenKey);
    hints.push(
      `【该往下翻了】这一屏已经点开过 ${taps} 条。别在同一屏反复看：` +
        '用 phone_act 的 swipe（direction 填 up）往下滑，等新内容加载出来再挑。',
    );
  }

  return hints;
}