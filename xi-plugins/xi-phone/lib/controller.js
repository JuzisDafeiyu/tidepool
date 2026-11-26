// @ts-check
/**
 * 手机操控器（照旧栈 `src/phone/index.ts` 的 PhoneRunner 等价搬迁）。
 *
 * 只保留一条通道：step(action) —— 只执行一个动作，返回操作后的屏幕，
 * 下一步由对话 Agent 自己决定。
 *
 * 「把任务丢给后台子代理整包跑完」那条路旧栈已删，这里也不搬。
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Adb } from './adb.js';
import { BlindTapGuard } from './blind-guard.js';
import { isFeedPackage } from './browse.js';
import { noteCopiedLink, noteCopyTap } from './clipboard-links.js';
import { formatObservation, isDeviceGoneMessage, PhoneDevice } from './device.js';
import { MuMu } from './mumu.js';
import { sleep } from './util.js';

/**
 * @typedef {object} PhoneStepAction
 * @property {'observe'|'tap'|'long_press'|'swipe'|'input'|'clear_input'|'key'|'open_app'|'wait'|'clipboard'} action
 * @property {number} [index]
 * @property {number} [x]
 * @property {number} [y]
 * @property {number} [x2]
 * @property {number} [y2]
 * @property {'up'|'down'|'left'|'right'} [direction]
 * @property {string} [text]
 * @property {string} [key]
 * @property {string} [app]
 * @property {number} [ms]
 */

/** 信息流上滑后多等一会儿再截图 / 读元素 */
const FEED_SWIPE_SETTLE_MS = 1_500;

/**
 * 按配置创建手机操控器
 * @param {object} options
 * @param {any} options.config phone 配置
 * @param {{info:(m:string)=>void,warn:(m:string)=>void,debug:(m:string)=>void,error:(m:string)=>void}} options.logger
 * @param {string} options.repoRoot
 * @param {string} options.dataDir
 * @param {import('./social.js').createSocialTracker extends (...args:any)=>infer T ? T : any} [options.social]
 * @param {(info:{component:string,event:string,message:string})=>void} [options.reportError]
 * @param {(info:{action:string, ok:boolean, app?:string, elements?:number, message?:string, sessionId?:string})=>void} [options.onStep] 动作流水回调（B5）
 * @returns {{device:PhoneDevice, step:Function, recordClip:Function, status:Function, close:Function, url?:undefined} | null}
 */
export function createPhoneController(options) {
  const { config, logger } = options;
  if (!config.enabled) return null;

  const adbPath = resolveAdbPath(config, options.repoRoot);
  if (!adbPath) {
    logger.error('手机操控已启用，但找不到 adb.exe（请设置 adbPath）');
    // 「失败的嘴」白名单里有 phone，但旧栈这个组件从没上报过 event 等于白名单空转；
    // 这里补上启动级的「adb 找不到」——她该主动说一句，别静默变哑巴。
    try {
      options.reportError?.({
        component: 'phone',
        event: 'adb_missing',
        message: '找不到 adb.exe（adbPath 没配好），手机上的事我动不了',
      });
    } catch {
      /* 上报失败不影响返回 null */
    }
    return null;
  }

  const mumu = new MuMu({
    managerPath: config.mumuManagerPath,
    index: config.mumuIndex,
    fallbackPort: config.adbPort,
    timeoutMs: config.commandTimeoutMs,
    logger,
    repoRoot: options.repoRoot,
  });

  const adb = new Adb({ adbPath, serial: '', timeoutMs: config.commandTimeoutMs, logger });
  const device = new PhoneDevice({ config, logger, adb, mumu, dataDir: options.dataDir });
  const runner = new PhoneRunner({
    config,
    logger,
    device,
    social: options.social,
    // 动作流水（B5）：不传下去的话每步都不会报事件（20261102 实测踩过）
    onStep: options.onStep,
  });

  logger.info(
    `手机操控已启用：adb=${adbPath}，MuMu 实例 ${config.mumuIndex}，最多 ${config.maxSteps} 步`,
  );
  return runner;
}

/** 单步执行器：一台设备同一时间只做一件事 */
class PhoneRunner {
  /**
   * @param {{config:any, logger:any, device:PhoneDevice, social?:any, onStep?:Function}} options
   */
  constructor(options) {
    this.config = options.config;
    this.logger = options.logger;
    this.device = options.device;
    this.social = options.social ?? null;
    /** 动作流水回调（B5）：每步结束报一条，成功失败都报 */
    this.onStep = options.onStep ?? null;
    /** 队列尾部 */
    this.tail = Promise.resolve();
    /** @type {any} */
    this.lastObservation = null;
    this.blindGuard = new BlindTapGuard();
  }

  /**
   * 执行一个动作（只做一步，执行完立刻重新看屏幕）
   * @param {PhoneStepAction} action
   * @param {{sessionId?:string}} [context]
   * @returns {Promise<{ok:boolean, action:string, detail:string, screen:any}>}
   */
  async step(action, context = {}) {
    const job = this.tail.then(() =>
      this.withDeviceRecovery(() => this.executeStep(action, context)),
    );
    this.tail = job.then(
      () => undefined,
      () => undefined,
    );

    /*
     * 动作流水（B5）：成功失败都报一条，交出去落盘（这里只报，绝不因为记录失败影响操作）。
     * 旧栈把这些进 Mongo `exec_logs`；新栈统一走 xi-observe 的事件通道（`data/events/`）。
     */
    let result;
    try {
      result = await job;
    } catch (error) {
      this.reportStep({
        action: String(action?.action ?? 'unknown'),
        ok: false,
        message: String(error instanceof Error ? error.message : error),
        sessionId: context?.sessionId ?? '',
      });
      throw error;
    }

    this.reportStep({
      action: String(result?.action ?? action?.action ?? 'unknown'),
      ok: result?.ok !== false,
      app: String(result?.screen?.packageName ?? ''),
      elements: Array.isArray(result?.screen?.elements) ? result.screen.elements.length : 0,
      sessionId: context?.sessionId ?? '',
    });
    return result;
  }

  /** 报一条动作流水（失败静默，不影响操作） */
  reportStep(info) {
    if (!this.onStep) return;
    try {
      this.onStep(info);
    } catch {
      /* 上报出问题不能反过来影响这一步 */
    }
  }

  /**
   * 录一小段屏幕（分享视频用）
   * @param {number} seconds
   * @returns {Promise<Buffer | null>}
   */
  async recordClip(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return null;

    try {
      const buffer = await this.withDeviceRecovery(async () => {
        await this.device.ensureReady();
        return this.device.recordScreen(seconds);
      });
      this.logger.debug(`录屏完成：${Math.round(buffer.length / 1024)} KB`);
      return buffer.length > 0 ? buffer : null;
    } catch (error) {
      this.logger.warn('录屏失败:', error instanceof Error ? error.message : error);
      return null;
    }
  }

  /** 设备状态 */
  async status() {
    const job = this.tail.then(() =>
      this.withDeviceRecovery(async () => {
        await this.device.ensureReady();
        const { width, height } = await this.device.size();
        const pkg = await this.device.currentPackage();
        return [
          `模拟器：已连接 ${this.device.serial}`,
          `物理分辨率：${width}x${height}`,
          `前台应用：${pkg}`,
          `视觉输入：${this.config.vision ? '开启' : '关闭（仅用 UI 树文字）'}`,
          `单次最多操作：${this.config.maxSteps} 步`,
        ].join('\n');
      }),
    );
    this.tail = job.catch(() => undefined);
    return job;
  }

  async close() {
    await this.device.close();
  }

  /** 掉线自愈：重连后重试一次 */
  async withDeviceRecovery(run) {
    try {
      return await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isDeviceGoneMessage(message)) throw error;

      this.logger.warn('手机掉线：作废就绪缓存，重新拉起模拟器后重试一次');
      this.device.invalidateReady();
      // 上一轮的屏幕已经不在了：按元素编号接着点会点到错地方
      this.lastObservation = null;
      await this.device.ensureReady();
      return run();
    }
  }

  /**
   * 单步执行体：一个动作 + 一次观察
   * @param {PhoneStepAction} action
   * @param {{sessionId?:string}} context
   */
  async executeStep(action, context) {
    await this.device.ensureReady();

    const before = await this.ensureObservation().catch(() => null);
    const label = describeStepAction(action, before);
    let ok = true;
    let detail = action.action === 'observe' ? '只看了屏幕，没有执行操作' : '';

    if (action.action !== 'observe') {
      try {
        detail = await this.performStep(action, context, before);
      } catch (error) {
        ok = false;
        detail = error instanceof Error ? error.message : String(error);
        this.logger.warn(`单步操作失败（${label}）：${detail}`);
      }
    }

    const screen = await this.device.observe({ withImage: true });
    this.lastObservation = screen;
    // 她真的进过自己的号：记一笔「上次看过」，只作为事实留给空闲活动用
    try {
      this.social?.noteVisit?.(screen.packageName);
    } catch {
      /* 记不住不影响操作 */
    }

    this.logger.info(
      `单步操作：${label} → ${ok ? detail : `失败（${detail}）`}｜前台 ${screen.packageName}｜元素 ${screen.elements.length} 个（${screen.elementsSource}${screen.elementsStable ? '/稳' : '/不稳定'}）`,
    );

    return { ok, action: label, detail, screen };
  }

  /** 取上一次观察（没有就现看一次，不生成图片） */
  async ensureObservation() {
    if (this.lastObservation) return this.lastObservation;
    const screen = await this.device.observe({ withImage: false });
    this.lastObservation = screen;
    return screen;
  }

  /**
   * 执行一个动作，返回可读结果；失败直接抛错
   * @param {PhoneStepAction} action
   * @param {{sessionId?:string}} context
   * @param {any} [before]
   * @returns {Promise<string>}
   */
  async performStep(action, context, before) {
    const screen = before ?? (await this.ensureObservation());

    switch (action.action) {
      case 'tap': {
        const point = resolveStepPoint(action, screen);
        const sessionId = context.sessionId ?? '';
        if (sessionId && isCopyButton(screen, action)) noteCopyTap(sessionId);
        const warning = await this.tapPoint(point, screen, 'tap');
        return warning
          ? `点击 (${point.x}, ${point.y})。${warning}`
          : `点击 (${point.x}, ${point.y})`;
      }

      case 'long_press': {
        const point = resolveStepPoint(action, screen);
        const warning = await this.tapPoint(point, screen, 'long_press');
        return warning
          ? `长按 (${point.x}, ${point.y})。${warning}`
          : `长按 (${point.x}, ${point.y})`;
      }

      case 'swipe': {
        let { x, y, x2, y2 } = action;

        if (
          (x === undefined || y === undefined || x2 === undefined || y2 === undefined) &&
          action.direction
        ) {
          const cx = Math.round(screen.width / 2);
          const cy = Math.round(screen.height / 2);
          const dx = Math.round(screen.width / 3);
          const dy = Math.round(screen.height / 3);
          if (action.direction === 'up') [x, y, x2, y2] = [cx, cy + dy, cx, cy - dy];
          if (action.direction === 'down') [x, y, x2, y2] = [cx, cy - dy, cx, cy + dy];
          if (action.direction === 'left') [x, y, x2, y2] = [cx + dx, cy, cx - dx, cy];
          if (action.direction === 'right') [x, y, x2, y2] = [cx - dx, cy, cx + dx, cy];
        }

        if (x === undefined || y === undefined || x2 === undefined || y2 === undefined) {
          throw new Error('滑动缺少方向或坐标');
        }

        const feedScroll = isFeedPackage(screen.packageName) && y2 < y;

        await this.device.swipe(x, y, x2, y2);
        this.blindGuard.nextScreen();

        if (feedScroll) {
          await this.device.wait(FEED_SWIPE_SETTLE_MS);
          return `滑动 (${x}, ${y}) → (${x2}, ${y2})（已等 ${(
            FEED_SWIPE_SETTLE_MS / 1000
          ).toFixed(1)} 秒让新内容加载）`;
        }

        return `滑动 (${x}, ${y}) → (${x2}, ${y2})`;
      }

      case 'input': {
        const text = action.text.trim();
        if (!text) throw new Error('要输入的内容为空');
        if (action.index !== undefined) {
          const point = resolveStepPoint(action, screen);
          await this.tapPoint(point, screen, 'tap');
        }
        return await this.device.typeText(text);
      }

      case 'clear_input': {
        const cleared = await this.device.clearInput();
        return cleared ? '已清空输入框' : '系统不支持全选清除，改用连续退格';
      }

      case 'key': {
        await this.device.press(action.key);
        if (['back', 'home', 'recents', 'power', 'wakeup'].includes(action.key.toLowerCase())) {
          this.blindGuard.nextScreen();
        }
        return `按键 ${action.key}`;
      }

      case 'open_app': {
        await this.device.launchApp(action.app);
        this.blindGuard.nextScreen();
        return `打开应用 ${action.app}`;
      }

      case 'wait': {
        const ms = Math.min(Math.max(action.ms ?? 1_000, 0), this.device.stepWaitLimit);
        await this.device.wait(ms);
        return `等待 ${ms}ms（单步上限 ${this.device.stepWaitLimit}ms）`;
      }

      case 'clipboard': {
        const text = (await this.device.readClipboard()).trim();
        if (!text) {
          return '剪贴板读不出来（主机剪贴板、Android shell、输入框粘贴三条路都试过了）。确认刚才真的点了「分享 → 复制链接」；如果 MuMu 没开剪贴板同步，可以先点开一个空输入框再读一次；实在读不到就把链接直接打出来。';
        }
        const link = normalizeVideoLink(text);
        if (!link) return `剪贴板内容：${text.slice(0, 200)}（里面没有链接）`;

        const sessionId = context.sessionId ?? '';
        if (sessionId) {
          const state = noteCopiedLink(sessionId, link);
          if (state === 'stale') {
            return '这条像是上一次复制留下的（这一轮还没点过「复制链接」）。再点一次「分享 → 复制链接」，然后重新读一遍剪贴板。';
          }
        }
        return `剪贴板里的链接：${link}`;
      }

      default:
        throw new Error(`不支持的动作：${String(/** @type {any} */ (action).action)}`);
    }
  }

  /**
   * 点击 / 长按的统一入口：先过盲点防重，执行成功后再登记位置
   * @param {{x:number,y:number}} point
   * @param {any} before
   * @param {'tap'|'long_press'} kind
   * @returns {Promise<string | undefined>}
   */
  async tapPoint(point, before, kind) {
    const decision = this.blindGuard.check(before, point);
    if (decision.blocked) {
      throw new Error(decision.message ?? '同一屏同一位置不能重复盲点');
    }

    if (kind === 'tap') await this.device.tap(point.x, point.y);
    else await this.device.longPress(point.x, point.y);

    this.blindGuard.note(before, point, decision.screenKey);
    return decision.warning;
  }
}

/**
 * 单步动作的可读描述
 * @param {PhoneStepAction} action
 * @param {any} [screen]
 * @returns {string}
 */
export function describeStepAction(action, screen) {
  switch (action.action) {
    case 'observe':
      return '查看屏幕';
    case 'tap':
      return action.index !== undefined
        ? `点击 [${action.index}]${elementText(screen, action.index)}`
        : `点击 (${action.x},${action.y})`;
    case 'long_press':
      return action.index !== undefined
        ? `长按 [${action.index}]${elementText(screen, action.index)}`
        : `长按 (${action.x},${action.y})`;
    case 'swipe':
      return action.direction
        ? `滑动 ${action.direction}`
        : `滑动 (${action.x},${action.y})→(${action.x2},${action.y2})`;
    case 'input':
      return `输入「${action.text.slice(0, 20)}」`;
    case 'clear_input':
      return '清空输入框';
    case 'key':
      return `按键 ${action.key}`;
    case 'open_app':
      return `打开应用 ${action.app}`;
    case 'wait':
      return `等待 ${action.ms ?? 1_000}ms`;
    case 'clipboard':
      return '读取剪贴板';
    default:
      return '未知动作';
  }
}

/**
 * 被点 / 长按的元素文字（读不到就是空串）
 * @param {any} screen
 * @param {number} [index]
 * @returns {string}
 */
function elementText(screen, index) {
  if (!screen || index === undefined) return '';
  const element = screen.elements.find((/** @type {any} */ item) => item.index === index);
  const text = (element?.text || element?.desc || '').replace(/\s+/g, ' ').trim();
  return text ? `「${text.slice(0, 16)}」` : '';
}

/**
 * 这一下点的是不是「复制 / 复制链接」
 * @param {any} observation
 * @param {{index?:number,x?:number,y?:number}} action
 * @returns {boolean}
 */
function isCopyButton(observation, action) {
  /** @type {any} */
  let element;
  if (action.index !== undefined) {
    element = observation.elements.find((/** @type {any} */ item) => item.index === action.index);
  } else if (action.x !== undefined && action.y !== undefined) {
    element = observation.elements.find((/** @type {any} */ item) =>
      pointInside(item.bounds, action.x, action.y),
    );
  }
  if (!element) return false;
  return /复制/.test(`${element.text} ${element.desc}`);
}

/**
 * 坐标是否落在 bounds 里
 * @param {string} bounds
 * @param {number} x
 * @param {number} y
 * @returns {boolean}
 */
function pointInside(bounds, x, y) {
  const matched = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(bounds);
  if (!matched) return false;
  const [x1, y1, x2, y2] = [
    Number(matched[1]),
    Number(matched[2]),
    Number(matched[3]),
    Number(matched[4]),
  ];
  return x >= x1 && x <= x2 && y >= y1 && y <= y2;
}

/**
 * 元素编号 → 中心坐标；没有编号就用给定坐标
 * @param {{index?:number,x?:number,y?:number}} action
 * @param {any} observation
 * @returns {{x:number,y:number}}
 */
function resolveStepPoint(action, observation) {
  if (action.index !== undefined) {
    const element = observation.elements.find((/** @type {any} */ item) => item.index === action.index);
    if (!element) {
      throw new Error(`元素编号 ${action.index} 不在当前界面上，先看一眼屏幕再点`);
    }
    return { x: element.x, y: element.y };
  }

  if (action.x === undefined || action.y === undefined) {
    throw new Error('缺少坐标：请给 index 或 x/y');
  }
  return { x: action.x, y: action.y };
}

/**
 * 解析 adb 路径：配置 → MuMu 自带 adb → PATH 里的 adb
 * @param {any} config
 * @param {string} repoRoot
 * @returns {string | null}
 */
function resolveAdbPath(config, repoRoot) {
  const configured = String(config.adbPath ?? '').trim();
  if (configured) return existsSync(configured) ? configured : null;

  const mumuManager = String(config.mumuManagerPath ?? '').trim();
  if (mumuManager && existsSync(mumuManager)) {
    const sibling = join(dirname(mumuManager), 'adb.exe');
    if (existsSync(sibling)) return sibling;
  }

  const candidates = [
    'D:/MuMuPlayer/nx_main/adb.exe',
    'C:/Program Files/Netease/MuMuPlayer-12.0/nx_main/adb.exe',
    'C:/Program Files/Netease/MuMuPlayerGlobal-12.0/nx_main/adb.exe',
    join(repoRoot, 'MuMuPlayer', 'nx_main', 'adb.exe'),
  ];
  const found = candidates.find((path) => existsSync(path));
  if (found) return found;

  // 交给 PATH 解析；真找不到时 spawn 会报 ENOENT
  return 'adb';
}

/**
 * 从分享文案里认出视频链接（照旧栈 `src/video/link.ts` 只留必要部分）
 * @param {string} text
 * @returns {string | null}
 */
export function normalizeVideoLink(text) {
  const value = (text ?? '').trim();
  if (!value) return null;

  const url = /(https?:\/\/[^\s"'<>]+)/.exec(value);
  if (url) return url[1];

  const bv = /(BV[0-9A-Za-z]{10})/.exec(value);
  if (bv) return bv[1];

  return null;
}

// 兼容：工具层用 sleep 做短暂停顿
export { sleep };