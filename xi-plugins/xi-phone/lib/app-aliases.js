// @ts-check
/**
 * 常见应用名 → 包名（照旧栈 `src/phone/app-aliases.ts` 等价搬迁）。
 *
 * 这里只做名字翻译，不做任何「该不该打开」的判断。
 * 认不出来就把原值还回去：调用方保持原来的失败行为，不静默改成别的应用。
 */

export const APP_ALIASES = {
  设置: 'com.android.settings',
  settings: 'com.android.settings',
  qq: 'com.tencent.mobileqq',
  QQ: 'com.tencent.mobileqq',
  微信: 'com.tencent.mm',
  小黑盒: 'com.max.xiaoheihe',
  xiaoheihe: 'com.max.xiaoheihe',
  bilibili: 'tv.danmaku.bili',
  b站: 'tv.danmaku.bili',
  B站: 'tv.danmaku.bili',
  哔哩哔哩: 'tv.danmaku.bili',
  小破站: 'tv.danmaku.bili',
  浏览器: 'com.android.browser',
};

/**
 * 名字或包名 → 包名
 * @param {string} name
 * @returns {string}
 */
export function resolveAppPackage(name) {
  const value = name.trim();
  if (!value) return value;
  return APP_ALIASES[value] ?? APP_ALIASES[value.toLowerCase()] ?? value;
}