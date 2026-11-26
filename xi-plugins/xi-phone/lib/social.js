// @ts-check
/**
 * 她自己社交账号的「上次看过」记录（照旧栈 `src/phone/social.ts` 等价搬迁）。
 *
 * 只记事实：她上次真正打开 / 停留 bilibili、小黑盒是什么时候。
 * 不设阈值、不做提醒、不排任务；读写失败都静默。
 */
import { join } from 'node:path';
import { readJsonFile, writeJsonAtomic, describeAge } from './util.js';

const PLATFORM_BY_PACKAGE = {
  'tv.danmaku.bili': 'bilibili',
  'com.max.xiaoheihe': 'xiaoheihe',
};

const PLATFORM_LABEL = {
  bilibili: 'b 站',
  xiaoheihe: '小黑盒',
};

/** 同一平台重复观察的节流 */
const NOTE_THROTTLE_MS = 10 * 60_000;

/** @type {Map<string, number>} */
const visits = new Map();
let loaded = false;
/** @type {Promise<void> | null} */
let loading = null;

/**
 * 创建一个「社交访问记录」实例（一个插件一份；不污染进程全局）
 * @param {string} dataRoot
 */
export function createSocialTracker(dataRoot) {
  const statePath = join(dataRoot, 'phone-social.json');

  async function load() {
    if (loaded) return;
    if (loading) return loading;

    loading = (async () => {
      try {
        const parsed = /** @type {Record<string, unknown> | null} */ (await readJsonFile(statePath));
        for (const platform of Object.keys(PLATFORM_LABEL)) {
          const value = parsed?.[platform];
          if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
            visits.set(platform, Math.max(visits.get(platform) ?? 0, value));
          }
        }
      } catch {
        // 文件不存在 / 坏了：按「还没怎么看过」处理
      } finally {
        loaded = true;
        loading = null;
      }
    })();

    return loading;
  }

  async function persist() {
    try {
      await writeJsonAtomic(statePath, Object.fromEntries(visits));
    } catch {
      // 记不住时间不影响她自己刷手机
    }
  }

  return {
    /**
     * @param {string} packageName
     * @returns {'bilibili'|'xiaoheihe'|null}
     */
    platformOf(packageName) {
      return PLATFORM_BY_PACKAGE[packageName.trim().toLowerCase()] ?? null;
    },

    /**
     * @param {string} packageName
     * @param {number} [at]
     */
    noteVisit(packageName, at = Date.now()) {
      const platform = PLATFORM_BY_PACKAGE[packageName.trim().toLowerCase()];
      if (!platform) return;

      const last = visits.get(platform) ?? 0;
      if (last > 0 && at - last < NOTE_THROTTLE_MS) return;

      visits.set(platform, at);
      void load()
        .then(persist)
        .catch(() => undefined);
    },

    /**
     * 给空闲活动的「你记得的事」：只陈述上次什么时候看过
     * @param {number} [at]
     * @returns {string[]}
     */
    lines(at = Date.now()) {
      void load();

      const platforms = Object.keys(PLATFORM_LABEL);
      /** @type {string[]} */
      const lines = [];

      for (const platform of platforms) {
        const last = visits.get(platform);
        if (!last) continue;
        lines.push(`- ${PLATFORM_LABEL[platform]}：${describeAge(Math.max(0, at - last))}你去看过`);
      }

      const unknown = platforms.filter((platform) => !visits.get(platform));
      if (unknown.length > 0) {
        const names = unknown.map((platform) => PLATFORM_LABEL[platform]).join(' / ');
        lines.push(`- ${names}：还没怎么看过`);
      }

      return lines;
    },
  };
}