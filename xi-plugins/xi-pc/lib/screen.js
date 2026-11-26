// @ts-check
/**
 * 屏幕捕获（等价搬自旧栈 `src/pc/screen.ts`，去掉 sharp 压缩）
 *
 * 旧栈为了喂给模型，额外压了一张 JPEG data URI；新栈宿主当前不接收助手侧图片，
 * 这一批**不做压缩**：截图原样落盘，`pc_show` 直接把它当图片段发给他。
 * 物理像素尺寸由 PowerShell 返回，后面输入批次换算坐标时直接用。
 */
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { runPcScript } from './powershell.js';

/** @typedef {{width:number, height:number, png:Buffer, path:string}} PcScreen */

export class PcScreenCapture {
  /**
   * @param {{cfg:any, logger:any}} options
   */
  constructor(options) {
    this.cfg = options.cfg;
    this.logger = options.logger;
  }

  /**
   * 抓一张当前屏幕
   * @returns {Promise<PcScreen>}
   */
  async capture() {
    await fs.mkdir(this.cfg.shotDir, { recursive: true });
    const file = join(this.cfg.shotDir, `screen-${Date.now()}.png`);

    const result = await runPcScript(
      'screenshot',
      { Out: file },
      {
        timeoutMs: this.cfg.stepTimeoutMs,
        logger: this.logger,
        scriptPath: this.cfg.scriptPath,
      },
    );

    if (!result.ok) {
      throw new Error(String(result.error || '截图失败'));
    }

    const png = await fs.readFile(file);
    const width = Number(result.width ?? 0);
    const height = Number(result.height ?? 0);
    if (!width || !height) {
      await this.discard({ path: file });
      throw new Error('截图尺寸读不出来');
    }

    this.logger?.debug?.(`已截屏：${width}x${height} → ${file}`);
    return { width, height, png, path: file };
  }

  /**
   * 删掉本次截图（不需要留档时）
   * @param {{path:string}} screen
   */
  async discard(screen) {
    try {
      await fs.unlink(screen.path);
    } catch {
      // 文件可能已经不在了
    }
  }
}