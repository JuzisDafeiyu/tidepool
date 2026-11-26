// @ts-check
/**
 * 窗口与进程（等价搬自旧栈 `src/pc/windows.ts` + `tools.ts` 的类别摘要）
 *
 * 只读枚举 / 聚焦 / 最小化 / 还原；不关闭、不结束进程。
 */
import { runPcScript } from './powershell.js';

/** @typedef {{pid:number, process:string, title:string, x:number, y:number, width:number, height:number}} PcWindow */
/** @typedef {{pid:number, process:string, title:string, idleSeconds:number}} PcForeground */
/** @typedef {{pid:number, name:string, memoryMb:number}} PcProcess */

export class PcWindows {
  /**
   * @param {{cfg:any, logger:any}} options
   */
  constructor(options) {
    this.cfg = options.cfg;
    this.logger = options.logger;
  }

  /**
   * @param {string} action
   * @param {Record<string, string|number|undefined>} args
   * @param {number} [timeoutMs]
   */
  script(action, args, timeoutMs) {
    return runPcScript(action, args, {
      timeoutMs: timeoutMs ?? this.cfg.stepTimeoutMs,
      logger: this.logger,
      scriptPath: this.cfg.scriptPath,
    });
  }

  /** @returns {Promise<PcWindow[]>} */
  async list() {
    const result = await this.script('windows', {});
    if (!result.ok) throw new Error(String(result.error || '窗口列表读取失败'));

    const raw = Array.isArray(result.windows) ? result.windows : [];
    return raw.map((item) => {
      const record = /** @type {Record<string, unknown>} */ (item);
      return {
        pid: Number(record.pid ?? 0),
        process: String(record.process ?? ''),
        title: String(record.title ?? ''),
        x: Number(record.x ?? 0),
        y: Number(record.y ?? 0),
        width: Number(record.width ?? 0),
        height: Number(record.height ?? 0),
      };
    });
  }

  /** 此刻有焦点的窗口（只读标题 / 进程名，不截图） @returns {Promise<PcForeground>} */
  async foreground(timeoutMs) {
    const result = await this.script('foreground', {}, timeoutMs ?? undefined);
    if (!result.ok) throw new Error(String(result.error || '前台窗口读取失败'));

    const record = /** @type {Record<string, unknown>} */ (result);
    return {
      pid: Number(record.pid ?? 0),
      process: String(record.process ?? ''),
      title: String(record.title ?? ''),
      idleSeconds: Number(record.idleSeconds ?? -1),
    };
  }

  /** 按标题或进程名聚焦；foreground=false 说明被前台锁定挡了 @returns {Promise<{process:string,title:string,foreground:boolean}>} */
  async focus(title) {
    return await this.windowAction('focus', title);
  }

  /** @returns {Promise<{process:string,title:string,foreground:boolean}>} */
  async minimize(title) {
    return await this.windowAction('minimize', title);
  }

  /** @returns {Promise<{process:string,title:string,foreground:boolean}>} */
  async restore(title) {
    return await this.windowAction('restore', title);
  }

  /**
   * @param {'focus'|'minimize'|'restore'} action
   * @param {string} title
   */
  async windowAction(action, title) {
    const needle = String(title ?? '').trim();
    if (!needle) throw new Error('要操作哪个窗口？');

    const result = await this.script(action, { Title: needle });
    if (!result.ok) {
      throw new Error(
        result.error === 'window not found' ? `没找到标题含「${needle}」的窗口` : String(result.error || '窗口操作失败'),
      );
    }

    return {
      process: String(result.process ?? ''),
      title: String(result.title ?? ''),
      foreground: result.foreground !== false,
    };
  }

  /** @returns {Promise<PcProcess[]>} */
  async processes(filter) {
    const result = await this.script('processes', { Filter: String(filter ?? '').trim() || undefined });
    if (!result.ok) throw new Error(String(result.error || '进程列表读取失败'));

    const raw = Array.isArray(result.processes) ? result.processes : [];
    return raw.map((item) => {
      const record = /** @type {Record<string, unknown>} */ (item);
      return {
        pid: Number(record.pid ?? 0),
        name: String(record.name ?? ''),
        memoryMb: Number(record.memoryMb ?? 0),
      };
    });
  }

  /** @returns {Promise<Record<string, unknown>>} */
  async info() {
    const result = await this.script('info', {});
    if (!result.ok) throw new Error(String(result.error || '系统信息读取失败'));
    return result;
  }
}

/**
 * 程序名 → 一句人话类别（PRESENCE 5.2：只说类别，不复述窗口标题）
 * 认不出来就说「在弄别的」，不猜内容。
 */
const PROGRAM_CATEGORIES = /** @type {Array<[RegExp,string]>} */ ([
  [/(webstorm|idea|pycharm|devenv|code|cursor|sublime|notepad\+\+|vim|nvim|emacs)/i, '在写代码'],
  [/(chrome|msedge|firefox|brave|opera)/i, '在看网页/刷东西'],
  [/(steam|epicgames|valorant|league|genshin|yuanshen|starrail|mumu|game|unity)/i, '在打游戏'],
  [/(potplayer|vlc|mpc|bilibili|iqiyi|youku|netflix|mpv)/i, '在看视频'],
  [/(wechat|weixin|qq|telegram|discord|dingtalk|feishu|slack)/i, '在聊天'],
  [/(winword|word|wps|excel|powerpnt|ppt|notion|obsidian|typora|onenote)/i, '在写东西'],
  [/(photoshop|illustrator|figma|blender|clipstudio|sai|procreate)/i, '在弄图'],
  [/(windowsterminal|powershell|cmd|conhost|wt)/i, '在敲命令'],
  [/(explorer)/i, '在翻文件'],
  [/(music|spotify|cloudmusic|foobar|netease)/i, '在听歌'],
]);

/** @param {string} process */
function categoryOf(process) {
  for (const [pattern, category] of PROGRAM_CATEGORIES) {
    if (pattern.test(process)) return category;
  }
  return '在弄别的';
}

/**
 * 从窗口列表里看出「他在干什么」：只给类别 + 程序名，不给标题原文
 * @param {Array<{title:string, process:string}>} list
 */
export function summarizeWindows(list) {
  const names = [...new Set(list.map((item) => item.process))].filter(Boolean);
  if (names.length === 0) return '他那边现在没有开着的窗口，可能走开了。';

  const categories = new Map();
  for (const name of names) {
    const category = categoryOf(name);
    const bucket = categories.get(category) ?? [];
    bucket.push(name);
    categories.set(category, bucket);
  }

  const ordered = [...categories.entries()].sort((a, b) => b[1].length - a[1].length);
  const [main, programs] = ordered[0];
  const extra = ordered.length > 1 ? `，还开着 ${ordered.length - 1} 类别的窗口` : '';
  return `他大概${main}${programs[0] ? `（${programs[0]}）` : ''}${extra}。没细看窗口标题。`;
}

/**
 * 进程列表版：同一套类别，只多给一个程序名
 * @param {Array<{name:string}>} list
 */
export function summarizeProcesses(list) {
  const names = [...new Set(list.map((item) => item.name))].filter(Boolean);
  if (names.length === 0) return '没看到他在跑什么程序，可能走开了。';

  const categories = new Map();
  for (const name of names) {
    const category = categoryOf(name);
    const bucket = categories.get(category) ?? [];
    bucket.push(name);
    categories.set(category, bucket);
  }

  const ordered = [...categories.entries()].sort((a, b) => b[1].length - a[1].length);
  const [main, programs] = ordered[0];
  return `看着像${main}${programs[0] ? `（${programs[0]}）` : ''}。没细看别的。`;
}