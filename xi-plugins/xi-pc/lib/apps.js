// @ts-check
/**
 * 程序与文件打开（等价搬自旧栈 `src/pc/apps.ts`）
 *
 * 三条通道都带白名单：URL 只认 http(s)，程序只认名单里的名字，
 * 文件只能落在 pathWhitelist 的根目录下面。
 * 真正打开的动作交给 PowerShell 的 Start-Process（URL / 程序 / 文件都走 ShellExecute）。
 */
import fs from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { runPcScript } from './powershell.js';

export class PcApps {
  /**
   * @param {{cfg:any, logger:any, runner?:Function}} options
   */
  constructor(options) {
    this.cfg = options.cfg;
    this.logger = options.logger;
    this.runner = options.runner ?? runPcScript;
  }

  /** 打开网址：只允许 http / https @param {string} url */
  async openUrl(url) {
    const value = String(url ?? '').trim();
    if (!value) throw new Error('要打开哪个网址？');

    /** @type {URL} */
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error('网址格式不对，要带 http:// 或 https://');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('只打开 http / https 网址');
    }

    await this.launch(parsed.toString());
    return `已打开网址：${parsed.toString()}`;
  }

  /** 启动白名单里的程序 @param {string} name */
  async openApp(name) {
    const raw = String(name ?? '')
      .trim()
      .toLowerCase()
      .replace(/\.exe$/, '');
    if (!raw) throw new Error('要打开哪个程序？');
    if (!/^[a-z0-9._ -]+$/.test(raw)) throw new Error('程序名里有不支持的字符');

    const allowed = Array.isArray(this.cfg.appWhitelist) ? this.cfg.appWhitelist : [];
    if (!allowed.includes(raw)) {
      throw new Error(`「${raw}」不在白名单里，能开的：${allowed.join('、') || '（空）'}`);
    }

    await this.launch(raw);
    return `已启动 ${raw}`;
  }

  /** 打开白名单根目录里的文件 / 文件夹 @param {string} target */
  async openPath(target) {
    const value = String(target ?? '').trim();
    if (!value) throw new Error('要打开哪个文件？');

    const absolute = resolve(value);
    /** @type {string} */
    let real;
    try {
      real = await fs.realpath(absolute);
    } catch {
      throw new Error(`文件不存在：${absolute}`);
    }

    const list = Array.isArray(this.cfg.pathWhitelist) ? this.cfg.pathWhitelist : [];
    /** @type {string[]} */
    const roots = [];
    for (const item of list) {
      const root = resolve(String(item));
      try {
        // 两边都过 realpath：Windows 的 8.3 短路径（ADMINI~1）和长路径会混着出现
        roots.push(await fs.realpath(root));
      } catch {
        roots.push(root);
      }
    }
    const hit = roots.some((root) => {
      const base = root.toLowerCase();
      const path = real.toLowerCase();
      return path === base || path.startsWith(`${base}${sep}`);
    });
    if (!hit) {
      throw new Error('这个路径不在允许的目录里，换个位置或者让我先问你');
    }

    await this.launch(real);
    return `已打开：${real}`;
  }

  /** 交给系统 shell 打开 @param {string} target */
  async launch(target) {
    const result = await this.runner(
      'open',
      { Target: target },
      { timeoutMs: this.cfg.stepTimeoutMs, logger: this.logger, scriptPath: this.cfg.scriptPath },
    );
    if (!result?.ok) {
      throw new Error(String(result?.error || `打不开：${target}`));
    }
  }
}