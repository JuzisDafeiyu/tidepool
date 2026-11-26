// @ts-check
/**
 * 盲点防重（照旧栈 `src/phone/blind-guard.ts` 等价搬迁）。
 *
 * 拿不到实时 UI 树时，记录「这一屏点过的位置」，区分两种：
 *   - 重复点：同一屏同一个位置再点一次 —— 不硬拦，改软询问「是不是在乱点」；
 *   - 乱点：同一屏已经盲点过多个不同位置还在点新位置 —— 这才直接拦下。
 *
 * 滑动 / 返回 / 回主页 / 打开应用算换了一屏。
 * 实时树可用时不拦，正常按钮可以重复点（例如「下一条」「+1」）。
 */
import { screenFingerprint } from './stability.js';

const SAME_POINT_TOLERANCE = 32;
const MAX_SCREENS = 60;
const MAX_POINTS_PER_SCREEN = 10;
const MAX_BLIND_DISTINCT_POINTS = 4;

export class BlindTapGuard {
  constructor() {
    this.epoch = 0;
    /** @type {Map<string, Array<{x:number,y:number,at:number}>>} */
    this.screens = new Map();
  }

  /** 换了一屏：之后的点击算在新屏上 */
  nextScreen() {
    this.epoch += 1;
  }

  /**
   * 点击前检查
   * @param {any} screen
   * @param {{x:number,y:number}} point
   * @returns {{blocked:boolean,message?:string,warning?:string,screenKey:string,blind:boolean}}
   */
  check(screen, point) {
    const source = screen.elementsSource ?? (screen.elements.length > 0 ? 'live' : 'none');
    const screenKey = screenFingerprint(screen, this.epoch);

    if (source === 'live' && screen.elements.length > 0) {
      return { blocked: false, screenKey, blind: false };
    }

    const tree =
      source === 'view'
        ? '系统 View 层级，且没有文字'
        : screen.elements.length > 0
          ? '只有上一次的旧元素表'
          : '完全没有元素';

    const points = this.screens.get(screenKey) ?? [];
    const hit = points.find(
      (item) =>
        Math.abs(item.x - point.x) <= SAME_POINT_TOLERANCE &&
        Math.abs(item.y - point.y) <= SAME_POINT_TOLERANCE,
    );

    if (hit) {
      return {
        blocked: false,
        screenKey,
        blind: true,
        warning:
          `【重复点了】你刚才在这个位置（${Math.round(point.x)}, ${Math.round(point.y)}）已经点过一次。` +
          '确认一下：是有意的（比如按钮没反应、想再点一次），还是在乱点？' +
          '有意就继续；如果是在乱点，就停下——用 key back 退回、或 swipe 换一屏再用 phone_screen 看，目的已经达到就收手。',
      };
    }

    if (points.length >= MAX_BLIND_DISTINCT_POINTS) {
      return {
        blocked: true,
        screenKey,
        blind: true,
        message:
          `【拦下：乱点】这一屏没有实时 UI 树（${tree}），` +
          `你已经盲点过 ${points.length} 个不同位置了，再点就是瞎点。` +
          '别按坐标继续乱点：用 key back 退回、或 swipe 换一屏，再用 phone_screen 看；目的已经达到就收手。',
      };
    }

    return { blocked: false, screenKey, blind: true };
  }

  /**
   * 点击真正执行成功后登记
   * @param {any} screen
   * @param {{x:number,y:number}} point
   * @param {string} [screenKey]
   */
  note(screen, point, screenKey) {
    const key = screenKey ?? screenFingerprint(screen, this.epoch);
    const points = this.screens.get(key) ?? [];

    const existing = points.find(
      (item) =>
        Math.abs(item.x - point.x) <= SAME_POINT_TOLERANCE &&
        Math.abs(item.y - point.y) <= SAME_POINT_TOLERANCE,
    );
    if (existing) {
      existing.at = Date.now();
    } else {
      points.push({ x: Math.round(point.x), y: Math.round(point.y), at: Date.now() });
      while (points.length > MAX_POINTS_PER_SCREEN) points.shift();
    }
    this.screens.set(key, points);

    while (this.screens.size > MAX_SCREENS) {
      const oldest = this.screens.keys().next().value;
      if (!oldest) break;
      this.screens.delete(oldest);
    }
  }
}