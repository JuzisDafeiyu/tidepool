// @ts-check
/**
 * 键鼠注入（等价搬自旧栈 `src/pc/input.ts`）
 *
 * 坐标一律用 0~1000 的相对坐标：模型看不到物理像素，换分辨率 / 改缩放都不会失去准头。
 * 键鼠动作串行（同一时刻只发一个），并发 click / type 不会打乱。
 */
import { runPcScript } from './powershell.js';

/** @typedef {{x:number, y:number}} PcPoint */

export class PcInput {
  /**
   * @param {{cfg:any, logger:any}} options
   */
  constructor(options) {
    this.cfg = options.cfg;
    this.logger = options.logger;
    /** @type {{width:number,height:number}|null} */
    this.screen = null;
    /** @type {Promise<any>} */
    this.tail = Promise.resolve();
  }

  /**
   * 排队跑一个 Windows 动作：click / type 并发时不再打乱码
   * @param {string} action
   * @param {Record<string, string|number|undefined>} args
   * @param {number} [timeoutMs]
   */
  exec(action, args, timeoutMs) {
    const next = this.tail.then(() =>
      runPcScript(action, args, {
        timeoutMs: timeoutMs ?? this.cfg.stepTimeoutMs,
        logger: this.logger,
        scriptPath: this.cfg.scriptPath,
      }),
    );
    // 前一步失败也不堵住队列（结果由调用方自己判断）
    this.tail = next.catch(() => undefined);
    return next;
  }

  /** 物理屏幕尺寸 */
  async screenSize() {
    if (this.screen) return this.screen;

    const info = await this.exec('info', {});
    const panel = /** @type {{width?:number, height?:number}|undefined} */ (info.screen);
    const width = Number(panel?.width ?? 0);
    const height = Number(panel?.height ?? 0);
    if (!info.ok || !width || !height) {
      throw new Error(String(info.error || '读不到屏幕尺寸'));
    }

    this.screen = { width, height };
    return this.screen;
  }

  /**
   * 相对坐标 → 物理像素
   * @param {PcPoint} point
   */
  async toPhysical(point) {
    const { width, height } = await this.screenSize();
    const x = clamp(point?.x, 0, 1000);
    const y = clamp(point?.y, 0, 1000);
    return {
      x: Math.round((x / 1000) * width),
      y: Math.round((y / 1000) * height),
    };
  }

  /**
   * @param {PcPoint} point
   * @param {{button?:'left'|'right', count?:number}} [options]
   */
  async click(point, options = {}) {
    const target = await this.toPhysical(point);
    const button = options.button ?? 'left';
    const count = Math.min(Math.max(Math.round(options.count ?? 1), 1), 3);

    const result = await this.exec('click', {
      X: target.x,
      Y: target.y,
      Button: button,
      Count: count,
    });
    if (!result.ok) throw new Error(String(result.error || '点击失败'));
    return `点击 (${point.x}, ${point.y}) → 物理 (${target.x}, ${target.y})`;
  }

  /** @param {PcPoint} point */
  async move(point) {
    const target = await this.toPhysical(point);
    const result = await this.exec('move', { X: target.x, Y: target.y });
    if (!result.ok) throw new Error(String(result.error || '移动鼠标失败'));
    return `鼠标移到 (${point.x}, ${point.y})`;
  }

  /**
   * 滚轮：positive 向下
   * @param {PcPoint} point
   * @param {number} delta
   */
  async scroll(point, delta) {
    const target = await this.toPhysical(point);
    const wheel = Math.min(Math.max(Math.round(Number(delta) || 0), -1200), 1200);
    const result = await this.exec('scroll', { X: target.x, Y: target.y, Delta: wheel });
    if (!result.ok) throw new Error(String(result.error || '滚动失败'));
    return `在 (${point.x}, ${point.y}) 滚动 ${wheel > 0 ? '向下' : '向上'} ${Math.abs(wheel)}`;
  }

  /**
   * @param {PcPoint} from
   * @param {PcPoint} to
   */
  async drag(from, to) {
    const a = await this.toPhysical(from);
    const b = await this.toPhysical(to);
    const result = await this.exec('drag', { X: a.x, Y: a.y, X2: b.x, Y2: b.y });
    if (!result.ok) throw new Error(String(result.error || '拖拽失败'));
    return `拖拽 (${from.x}, ${from.y}) → (${to.x}, ${to.y})`;
  }

  /** 输入文本（中文走剪贴板，不会变成乱码） @param {string} text */
  async typeText(text) {
    const value = String(text ?? '').trim();
    if (!value) throw new Error('要输入的内容为空');
    const result = await this.exec('type', { Text: value }, Math.max(this.cfg.stepTimeoutMs, 10_000));
    if (!result.ok) throw new Error(String(result.error || '输入失败'));
    return `已输入 ${value.length} 个字符`;
  }

  /** 按键 / 组合键，例如 ctrl+s @param {string} keys */
  async pressKey(keys) {
    const combo = String(keys ?? '').trim();
    if (!combo) throw new Error('按键为空');
    const result = await this.pressKeyRaw(combo);
    if (!result.ok) throw new Error(String(result.error || '按键失败'));
    return `按键 ${combo}`;
  }

  /** @param {string} combo */
  pressKeyRaw(combo) {
    return this.exec('key', { Keys: combo });
  }
}

/**
 * @param {number} value
 * @param {number} min
 * @param {number} max
 */
function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(Math.round(value), min), max);
}