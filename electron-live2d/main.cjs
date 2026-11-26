/**
 * 本地 Live2D 桌宠 —— Electron 主进程（21 号第十四节第 2 步：最小窗口 + 静态 Haru）
 *
 * 本步只做「开一个透明置顶窗口，把 Haru 站着渲染出来」：
 *   - 不连 ws、不驱动口型 / 眨眼 / 表情（那是第 3~5 步）；
 *   - 独立进程：`npm run pet:start`，**崩了绝不影响机器人本体**（21 号 §四 / §十二）；
 *   - 页面资源缺失或渲染失败 → 页面上明说 + 主进程打日志，**不许黑屏假装正常**（验收 #10）。
 *
 * 为什么用自定义 `pet://` 协议而不是 `loadFile`：
 *   `index.html` 里要 `import` l2d 的 ES 模块，`file://` 下 Chromium 会按跨源拦掉模块脚本
 *   （origin 为 null），只能自己注册一个标准且安全的协议来 serve 本地文件
 *   （替代方案 `webSecurity: false` 会连页面隔离一起放开，不采用）。
 *
 * 已知坑（21 号 §七，写在这里防止以后踩）：
 *   1. Windows 透明窗口 + alwaysOnTop 在部分显卡驱动下会闪 → 降级为「不透明 + 无边框」；
 *   2. 透明窗口不要开硬件加速全屏置顶，会黑屏；
 *   3. 缩放屏（125% / 150%）：BrowserWindow 的宽高是 DIP，页面里按 devicePixelRatio 放大 canvas 即可，
 *      不要在这里再乘 scaleFactor（乘了会翻倍）。
 */
// 读项目根的 .env：端口要跟 bot 那边的 LIVE2D_PET_PORT 对齐（不是给页面用的配置）
require('dotenv/config');
const { readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
/*
 * 主进程用 **CommonJS**（20261105 定，文件也改名 main.cjs）：
 *   - Electron 43 的 ESM 具名导入拿不到 `BrowserWindow`（它把 electron 当 CJS 暴露）；
 *   - `import electron from 'electron'` 只会拿到 renderer 变体（没有 `protocol`）；
 *   - createRequire 更糟：解析落到 node_modules 里那个 npm 包装器上，它满世界找 dist、还会下载。
 * CJS 的 `require('electron')` 由 Electron 内置优先提供，这三个坑一次绕开。
 */
const { app, BrowserWindow, globalShortcut, ipcMain, Menu, net, nativeImage, protocol, screen, Tray } = require('electron');
const WebSocket = require('ws');

const HERE = __dirname;
/** 桌宠自己的静态文件（main.js / preload.cjs / index.html / models/） */
const APP_ROOT = HERE;
/** 第三方渲染引擎（npm 的 l2d，MIT；不复制进仓库，跟着 node_modules 走） */
const DEPS_ROOT = path.resolve(HERE, '..', 'node_modules');

/** 窗口尺寸（DIP）。Haru 是站立半身，约 5:7 */
const WIN_WIDTH = 400;
const WIN_HEIGHT = 560;
/** 距屏幕右下角的留白 */
const MARGIN_RIGHT = 40;
const MARGIN_BOTTOM = 0;

/** `--selftest`：加载页面 → 等页面回报 → 打印结果并退出（自检用，正常启动不带） */
const SELFTEST = process.argv.includes('--selftest');
/** `--selftest-toggle`：只验「穿透 ↔ 可拖动」两下切换不报错（第 6 步） */
const SELFTEST_TOGGLE = process.argv.includes('--selftest-toggle');
/** `--selftest-tap`：模拟点一下模型，验 L1 互动真的触发（第 7 步，要配 `LIVE2D_PET_INTERACT_ENABLED=true`） */
const SELFTEST_TAP = process.argv.includes('--selftest-tap');
/** `--selftest-look`：验「鼠标一动，视线跟着动」（L1 的视线跟随，靠 l2d 自己的 followPointer） */
const SELFTEST_LOOK = process.argv.includes('--selftest-look');
/** `--selftest-roam`：验「贴着屏幕底边自己走一段」（批次 C：真开一次 roam，看窗口坐标动不动） */
const SELFTEST_ROAM = process.argv.includes('--selftest-roam');
/** `--selftest-bubble`：验「她说话时头顶冒气泡」（批次 C：塞一句 speak 帧，看气泡元素真显示） */
const SELFTEST_BUBBLE = process.argv.includes('--selftest-bubble');
/** 自检用：页面到底报过「点身体 / 点头」没有 */
let tapSeen = false;

/** 页面回报的两种终态（缺一不可，否则自检会一直挂着） */
const reports = { loaded: false, error: null };

/**
 * 汐的状态服务（21 号第 3 步起的 `Live2dPetServer`）：只在本机 loopback，默认端口 38091。
 * 它没开 / 挂了都只是「收不到状态」，窗口照样显示，**绝不因此起不来**。
 */
const PET_WS_URL = `ws://127.0.0.1:${Number(process.env.LIVE2D_PET_PORT) || 38091}`;
const RECONNECT_MS = 3000;

/** 窗口位置记忆（拖走之后下次还在原地；不进 Git） */
const WINDOW_STATE_FILE = path.join(HERE, 'window-state.json');
/**
 * 退出桌宠的全局快捷键。
 *
 * 必须有：窗口无边框、`skipTaskbar` 不进任务栏、默认还鼠标穿透——
 * 这三条叠起来等于**没有任何关掉它的入口**（20261030 实机踩到：用户在桌面上找不到能关的地方）。
 */
const QUIT_ACCELERATOR = 'CommandOrControl+Shift+Q';

/**
 * 自己走两步的开关（21 号 §16.6）。
 * **默认关**：不设这个变量时她一动不动，「能力默认退化」是 1.3 的硬要求。
 */
const ROAM_ENABLED = (process.env.LIVE2D_PET_ROAM_ENABLED || '').toLowerCase() === 'true';

/**
 * 点她有没有反应（21 号第 7 步 / L1 纯视觉互动）。
 *
 * **默认关**：`LIVE2D_PET_INTERACT_ENABLED` 不设就是「只显示、点了没反应」（21 号 §九）。
 * 只有 Electron 这个进程读它，bot 侧不需要知道。
 */
const INTERACT_ENABLED = /^(1|true|yes|on)$/i.test(
  (process.env.LIVE2D_PET_INTERACT_ENABLED ?? '').trim(),
);

/** 当前是不是「可拖动」模式（默认穿透） */
let clickable = false;
/** 托盘：无边框 + 不进任务栏，托盘和右键菜单是她「找得到、关得掉」的入口 */
let tray = null;
/** 她能不能自己走（菜单可来回切；初始看 LIVE2D_PET_ROAM_ENABLED，默认关） */
let roamEnabled = ROAM_ENABLED;
/** 主窗口（快捷键回调要用；关掉后置空） */
let petWindow = null;
/** 连着的桌宠状态服务（反向互动要往这里发；没连上就是 null） */
let petSocket = null;

/** 默认位置：右下角 */
function defaultPosition() {
  const { workArea } = screen.getPrimaryDisplay();
  return {
    x: workArea.x + workArea.width - WIN_WIDTH - MARGIN_RIGHT,
    y: workArea.y + workArea.height - WIN_HEIGHT - MARGIN_BOTTOM,
  };
}

/**
 * 上次拖到哪儿。读不出来、或那个位置已经不在任何屏幕里（拔了副屏 / 改了分辨率）
 * 就回右下角默认位——**不许把她扔到看不见的地方**。
 */
function resolvePosition() {
  try {
    // 去 BOM：Windows 上手工编辑过的 json 常带 BOM，JSON.parse 会直接抛
    const parsed = JSON.parse(readFileSync(WINDOW_STATE_FILE, 'utf8').replace(/^\uFEFF/, ''));
    const x = Number(parsed?.x);
    const y = Number(parsed?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ...defaultPosition(), from: 'default' };
    /*
     * 要求「至少露出 160px 宽、120px 高」才算位置可用（20261105：存过 -287 这种半个身子在屏外的位置，
     * 只要露一像素就算可见，重启后她照样被挤出屏幕）。看不见就回右下角。
     */
    const MIN_VISIBLE_X = Math.min(160, WIN_WIDTH);
    const MIN_VISIBLE_Y = Math.min(120, WIN_HEIGHT);
    const visible = screen.getAllDisplays().some(({ workArea }) => {
      const overlapX =
        Math.min(x + WIN_WIDTH, workArea.x + workArea.width) - Math.max(x, workArea.x);
      const overlapY =
        Math.min(y + WIN_HEIGHT, workArea.y + workArea.height) - Math.max(y, workArea.y);
      return overlapX >= MIN_VISIBLE_X && overlapY >= MIN_VISIBLE_Y;
    });
    if (!visible) {
      console.warn('[pet] 上次的位置已经不在任何屏幕里（换过屏？），回右下角');
      return { ...defaultPosition(), from: 'default' };
    }
    return { x, y, from: 'saved' };
  } catch {
    return { ...defaultPosition(), from: 'default' };
  }
}

function savePosition(win) {
  if (!win || win.isDestroyed()) return;
  const [x, y] = win.getPosition();
  try {
    writeFileSync(WINDOW_STATE_FILE, JSON.stringify({ x, y }), 'utf8');
  } catch (error) {
    console.warn(`[pet] 窗口位置没存上：${error instanceof Error ? error.message : String(error)}`);
  }
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'pet',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

/**
 * `pet://app/<相对路径>` → electron-live2d/
 * `pet://deps/<相对路径>` → node_modules/
 *
 * 只允许落在各自根目录内（挡住 `..` 穿越），找不到就 404，由页面显示错误而不是白屏。
 */
function handlePetRequest(request) {
  try {
    const url = new URL(request.url);
    const root = url.hostname === 'deps' ? DEPS_ROOT : APP_ROOT;
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.resolve(root, rel);
    if (file !== root && !file.startsWith(root + path.sep)) {
      return new Response('forbidden', { status: 403 });
    }
    return net.fetch(pathToFileURL(file).toString());
  } catch (error) {
    return new Response(`bad request: ${error instanceof Error ? error.message : String(error)}`, {
      status: 400,
    });
  }
}

function createWindow() {
  const { x, y, from } = resolvePosition();
  console.log(`[pet] 窗口位置 ${x},${y}（${from === 'saved' ? '上次拖动的位置' : '默认右下角'}）`);

  const win = new BrowserWindow({
    width: WIN_WIDTH,
    height: WIN_HEIGHT,
    x,
    y,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    resizable: false,
    focusable: false,
    fullscreenable: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // preload 用 .cjs：本包 package.json 是 type=module，沙箱化 preload 只认 CommonJS
      preload: path.join(HERE, 'preload.cjs'),
    },
  });

  // 默认穿透：桌宠不挡他点桌面；按 Ctrl+Shift+P 切到可拖动（第 6 步）
  win.setIgnoreMouseEvents(true, { forward: true });

  // 拖动后记住位置（防抖 400ms：原生拖动过程中 move 会连续触发）
  let saveTimer = null;
  win.on('move', () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => savePosition(win), 400);
    saveTimer.unref?.();
  });
  win.on('closed', () => {
    if (saveTimer) clearTimeout(saveTimer);
    petWindow = null;
  });

  win.webContents.on('console-message', (_event, level, message) => {
    if (level >= 1) console.log(`[pet] ${message}`);
    // 自检用：页面报过「点身体 / 点头」就说明 L1 链路通了
    if (typeof message === 'string' && (message.includes('点身体') || message.includes('点头'))) {
      tapSeen = true;
    }
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error(`[pet] 渲染进程退出：${details.reason}`);
    report('error', `渲染进程退出：${details.reason}`);
  });
  win.webContents.on('did-fail-load', (_event, code, description, url) => {
    console.error(`[pet] 页面加载失败 ${code} ${description} ${url}`);
    report('error', `页面加载失败 ${code} ${description}`);
  });

  /*
   * 穿什么：默认由宿主的帧决定（`PetFrame.look`），这条只是**调样式时用的入口**——
   * `PET_LOOK=cape:claude` 起窗就穿那一套，省得等宿主推。不设 = 页面默认（女仆装 + 原版配色）。
   */
  const lookParam = String(process.env.PET_LOOK || '').trim();
  const lookQuery = (() => {
    if (!lookParam) return '';
    const [outfit, scheme] = lookParam.split(':');
    const q = new URLSearchParams();
    if (scheme) q.set('scheme', scheme);
    if (outfit) q.set('outfit', outfit);
    q.set('lookFrom', 'env');
    return '?' + q.toString();
  })();

  win.loadURL('pet://app/index.html' + lookQuery).catch((error) => {
    console.error(`[pet] loadURL 失败：${error instanceof Error ? error.message : String(error)}`);
    report('error', `loadURL 失败：${error instanceof Error ? error.message : String(error)}`);
  });

  // 页面首帧就绪后再连，避免最早的几帧打到还没加载完的渲染进程上
  win.webContents.once('did-finish-load', () => {
    sendUi(win); // 先把「穿透 / 互动」的初始状态告诉页面
    attachPetSocket(win);
    attachDragWatch(win); // 被拎起来（靠窗口 move 反推，原生 drag 不产生 JS 事件）
    if (roamEnabled) scheduleRoam(win); // 自己走两步（默认关）
  });

  return win;
}

/**
 * 切「穿透 ↔ 可拖动」（21 号第 6 步）。
 *
 * 默认穿透：不挡他点桌面。切到可拖动后才吃鼠标事件，靠无边框窗口的原生拖动
 * （页面 `#stage` 上的 `-webkit-app-region: drag`）挪位置；拖完再按一次切回来。
 * 页面收到 `pet:ui` 会在右上角提示一句，免得他不知道自己按了什么。
 */
function applyClickable(win, next) {
  if (!win || win.isDestroyed()) return;
  clickable = next;
  win.setFocusable(next);
  if (next) {
    win.setIgnoreMouseEvents(false);
    win.show();
    win.focus();
  } else {
    win.setIgnoreMouseEvents(true, { forward: true });
  }
  sendUi(
    win,
    next
      ? `可站近看了：按住她能拖，点她会有反应；${QUIT_ACCELERATOR.replace('CommandOrControl', 'Ctrl')} 关掉桌宠`
      : `已恢复穿透（鼠标点击会穿到桌面）；${QUIT_ACCELERATOR.replace('CommandOrControl', 'Ctrl')} 关掉桌宠`,
  );
  console.log(`[pet] ${next ? '可拖动' : '穿透'}模式`);
}

/** 把界面状态推给页面：穿透与否、互动是否开着、要不要提示一句 */
function sendUi(win, hint = '') {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('pet:ui', { clickable, interact: INTERACT_ENABLED, hint });
}

/* ---------------- 托盘与右键菜单（批次 C） ---------------- */

/** 形象包里现有的配色与服装（与 `models/whale/figure.json` 的 axes 对齐） */
const SCHEME_LABELS = [
  ['deepseek', 'DeepSeek 原版'],
  ['harness', 'Harness 灰'],
  ['chatgpt', 'ChatGPT'],
  ['claude', 'Claude'],
  ['gemini', 'Gemini'],
  ['qwen', '通义千问'],
  ['kimi', 'Kimi'],
  ['minimax', 'MiniMax'],
];
const OUTFIT_LABELS = [
  ['maid', '女仆装'],
  ['cape', '披风'],
  ['crew', '工装'],
];

/** 叫她出来 / 藏起来。藏起来 ≠ 退出：她还在跑，只是不在桌面上碍事 */
function toggleVisible(win) {
  if (!win || win.isDestroyed()) return;
  if (win.isVisible()) {
    win.hide();
    console.log('[pet] 藏起来了（托盘里还能叫她）');
    return;
  }
  win.showInactive(); // 不抢焦点：他正在打字时别把光标拽走
  console.log('[pet] 出来了');
}

/**
 * 换衣 / 换色：**不在这里决定**。
 *
 * 窗口只是替他点一下，真正「穿什么」是汐那边记着的（`xi-live2d` 的 look 状态），
 * 她会推一帧过来。宿主没连上就直说，不自己偷偷换——不然桌面上的人和 QQ 里的她对不上。
 */
function askLook(patch) {
  if (!petSocket || petSocket.readyState !== WebSocket.OPEN) {
    console.warn('[pet] 状态服务没连上，换装没发出去（等它起来再试）');
    return false;
  }
  try {
    petSocket.send(JSON.stringify({ type: 'look', ...patch }));
    return true;
  } catch {
    return false;
  }
}

/** 菜单（每次现搭：选项文字和能否自己走都在变） */
function petMenuTemplate(win) {
  return [
    { label: '叫她出来 / 藏起来', click: () => toggleVisible(win) },
    {
      label: '现在走两步',
      // 立刻走一次（不等 5~15 分钟那个随机间隔）；「允许她自己走」是另一件事
      click: () => {
        roamEnabled = true;
        console.log('[pet] 菜单：现在就让她走一段');
        roam(win);
      },
    },
    {
      label: roamEnabled ? '不自己走了' : '允许她自己走',
      click: () => {
        roamEnabled = !roamEnabled;
        if (!roamEnabled) {
          if (roamTimer) clearTimeout(roamTimer);
          roamTimer = null;
          console.log('[pet] 不自己走了');
        } else {
          console.log('[pet] 允许她自己走（5~15 分钟才晃一次，不是定时散步）');
          scheduleRoam(win);
        }
      },
    },
    { type: 'separator' },
    {
      label: '换身衣服',
      submenu: OUTFIT_LABELS.map(([id, label]) => ({
        label,
        click: () => askLook({ outfit: id }),
      })),
    },
    {
      label: '换个配色',
      submenu: SCHEME_LABELS.map(([id, label]) => ({
        label,
        click: () => askLook({ scheme: id }),
      })),
    },
    { type: 'separator' },
    { label: '退出桌宠', click: () => app.quit() },
  ];
}

/** 托盘：无边框窗口不进任务栏，没有它就只能靠全局快捷键记得她还活着 */
function createTray(win) {
  if (tray) return;
  // 用形象包自带的缩略图当图标；没素材就老实说，不画个空白托盘骗人
  const iconPath = path.join(HERE, 'models', 'whale', 'thumbs', 'deepseek.png');
  let icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    console.warn(`[pet] 托盘图标读不到（${iconPath}），这次不做托盘`);
    return;
  }
  icon = icon.resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('汐');
  tray.setContextMenu(Menu.buildFromTemplate(petMenuTemplate(win)));
  tray.on('click', () => toggleVisible(win));
  console.log('[pet] 托盘已就位（点一下叫她出来 / 藏起来）');
}

/* ---------------- 被拎起来 / 自己走两步 ---------------- */

/** 程序自己挪窗口时置 true，免得把自动漂移误判成「他在拖」 */
let programmaticMove = false;
/** 他拖过之后，多久不自动走（21 号 §16 护栏 2：拖住她就停） */
let roamPausedUntil = 0;
/** 自动漂移的定时器 */
let roamTimer = null;

/**
 * 他拖窗口时演「被拎起来」。
 *
 * 为什么要绕这一圈：拖动走的是无边框窗口的原生 `-webkit-app-region: drag`，
 * **那条路径不产生任何 JS 事件**，页面根本不知道自己在被拖。
 * 只能由主进程监听窗口 `move` 事件反推：一直在动 = 被拎着，停 400ms = 放下。
 */
function attachDragWatch(win) {
  let active = false;
  let idleTimer = null;
  win.on('move', () => {
    if (programmaticMove || win.isDestroyed()) return;
    if (!active) {
      active = true;
      win.webContents.send('pet:drag', { active: true });
    }
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      active = false;
      if (!win.isDestroyed()) win.webContents.send('pet:drag', { active: false });
      roamPausedUntil = Date.now() + 30 * 60 * 1000;
    }, 400);
  });
  win.on('closed', () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (roamTimer) clearTimeout(roamTimer);
  });
}

/**
 * 自己走一小段（21 号 §16「L0 微移动」的落地版）。
 *
 * **与 §16 的差异，要记进文档**：§16 定的是「±50px、10~20px/分钟」。那个速度下
 * 每秒只挪 0.2px，腿摆动会完全不成比例（看起来像原地踏步）。这里改成
 * **每 5~15 分钟走 2 秒、约 40px**：偶尔挪几步，腿和位移的比例才对得上。
 *
 * 护栏（§16 五条里的四条，第五条「手动隐身」本版没做）：
 *   ① 不总是动——5~15 分钟才一次；② 拖过就停 30 分钟；③ 走动时窗口本来就可穿透；
 *   ⑤ 多屏边界——用 `getDisplayMatching` 限定在她所在那块屏的工作区里。
 */
function scheduleRoam(win) {
  const delay = (5 + Math.random() * 10) * 60 * 1000;
  roamTimer = setTimeout(() => {
    if (!win || win.isDestroyed() || !roamEnabled) return;
    if (Date.now() < roamPausedUntil) {
      const min = Math.ceil((roamPausedUntil - Date.now()) / 60000);
      console.log(`[pet] 他刚拖过她，${min} 分钟内不自己走`);
      scheduleRoam(win);
      return;
    }
    roam(win);
  }, delay);
  if (roamTimer.unref) roamTimer.unref();
}

function roam(win) {
  if (!win || win.isDestroyed() || !roamEnabled) return;
  const bounds = win.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  const minX = area.x;
  const maxX = area.x + area.width - bounds.width;

  /*
   * 批次 C：从「随机挪 40px」改成「贴着屏幕底边走一段」。
   * 贴着走的意思是：横向走一段 80~220px（约 42px/秒，走 2~5 秒），
   * 离底边不远（160px 内）就顺手沉到底；已经贴边了就掉头，
   * 不再出现「原地抽搐」那种感觉。
   */
  let dir = Math.random() < 0.5 ? -1 : 1;
  if (bounds.x <= minX + 24) dir = 1;
  else if (bounds.x >= maxX - 24) dir = -1;

  const distance = Math.round(80 + Math.random() * 140);
  const targetX = Math.max(minX, Math.min(maxX, bounds.x + dir * distance));
  const delta = targetX - bounds.x;
  if (Math.abs(delta) < 8) {
    console.log(`[pet] 这一段走不动（已经贴在边上），等下一轮`);
    scheduleRoam(win);
    return;
  }
  console.log(
    `[pet] 走：x ${Math.round(bounds.x)} → ${targetX}（${Math.round(delta)}px，约 ${(Math.abs(delta) / 42).toFixed(1)} 秒）`,
  );

  const bottomY = area.y + area.height - bounds.height;
  const dropTo = bottomY - bounds.y; // >0 表示她浮在底边上方
  const sink = dropTo > 0 && dropTo <= 160;

  // 20 步/秒；走多远决定走多久，别让她瞬移
  const steps = Math.max(10, Math.round((Math.abs(delta) / 42) * 20));
  let i = 0;
  win.webContents.send('pet:walk', { active: true, dir: Math.sign(delta) });
  const timer = setInterval(() => {
    if (!win || win.isDestroyed() || i >= steps || !roamEnabled) {
      clearInterval(timer);
      if (win && !win.isDestroyed()) {
        win.webContents.send('pet:walk', { active: false });
        // 最后一步的 move 事件可能晚到，延一下再解除标记，免得被当成他在拖
        setTimeout(() => {
          programmaticMove = false;
        }, 150);
      }
      scheduleRoam(win);
      return;
    }
    i += 1;
    programmaticMove = true;
    const k = i / steps;
    const nx = Math.round(bounds.x + delta * k);
    const ny = sink ? Math.round(bounds.y + dropTo * k) : bounds.y;
    win.setPosition(nx, ny);
  }, 50);
}

/**
 * 连汐的状态服务，把帧转给页面（21 号第 4 步）。
 *
 * 断线 3 秒重连：机器人那边重启 / 服务没开都只影响「有没有状态」，
 * 窗口不崩、不黑屏（21 号验收 #8）。
 */
function attachPetSocket(win) {
  let socket = null;
  let retry = null;
  let closed = false;
  /** 只在第一次收到口型帧时打一行日志，免得每句话都刷屏 */
  let spokeOnce = false;

  const schedule = () => {
    if (closed || win.isDestroyed()) return;
    retry = setTimeout(open, RECONNECT_MS);
    retry.unref();
  };

  const open = () => {
    if (closed || win.isDestroyed()) return;
    let ws;
    try {
      ws = new WebSocket(PET_WS_URL);
    } catch (error) {
      console.warn(`[pet] 连不上状态服务：${error instanceof Error ? error.message : String(error)}`);
      schedule();
      return;
    }
    socket = ws;
    ws.on('open', () => {
      petSocket = ws;
      console.log(`[pet] 已连上汐的状态服务 ${PET_WS_URL}`);
    });
    ws.on('message', (raw) => {
      try {
        const frame = JSON.parse(raw.toString());
        if (frame?.type === 'speak' && !spokeOnce) {
          spokeOnce = true;
          console.log(`[pet] 收到她的口型帧（${frame.durationMs}ms）`);
        }
        if (!win.isDestroyed()) win.webContents.send('pet:frame', frame);
      } catch {
        // 脏数据丢掉就好，别让一行坏 JSON 把转发放大成异常
      }
    });
    ws.on('close', () => {
      if (petSocket === ws) petSocket = null;
      socket = null;
      schedule();
    });
    ws.on('error', () => {
      // close 紧随其后，重连交给 schedule；这里只是别让错误冒成未捕获异常
    });
  };

  open();

  win.on('closed', () => {
    closed = true;
    if (retry) clearTimeout(retry);
    try {
      socket?.close();
    } catch {
      /* 关窗口时连不上反而正常 */
    }
  });
}

/** 页面 / 主进程的错误统一从这里过：非自检只打日志，自检里用来判定成败 */
function report(kind, payload) {
  if (!SELFTEST) return;
  if (kind === 'loaded') reports.loaded = true;
  if (kind === 'error') reports.error = payload;
  finishSelfTest();
}

function finishSelfTest() {
  if (!SELFTEST) return;
  if (!reports.loaded && reports.error === null) return;
  if (reports.error !== null) {
    console.error(`[pet selftest] 失败：${reports.error}`);
    app.exit(1);
    return;
  }
  console.log('[pet selftest] 通过：页面已渲染大肥鱼（loaded）');
  // 贴边自检自己决定什么时候退：它要再等 6 秒看窗口真的挪没挪
  if (SELFTEST_ROAM || SELFTEST_BUBBLE) return;
  void saveShotThenExit();
}

/**
 * `--shot=<路径>`：自检通过时把窗口内容存成 PNG 再退出。
 *
 * 为什么需要它：她这张脸是画出来的，换装 / 飘动这些「对不对」只能看，
 * 靠 `loaded` 只知道没崩。capturePage 抓的是页面本身（不是桌面），
 * 窗口被别的窗挡住也照样抓得到。
 */
async function saveShotThenExit() {
  const arg = process.argv.find((a) => a.startsWith('--shot='));
  if (arg) {
    const file = arg.slice('--shot='.length);
    try {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) throw new Error('没有窗口');
      // 等两帧：loaded 是模型加载完那一刻，画面还没画上去，马上抓会得到一张全透明的空图
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const image = await win.webContents.capturePage();
      writeFileSync(file, image.toPNG());
      console.log(`[pet] 截图已存：${file}`);
    } catch (error) {
      console.error(`[pet selftest] 截图失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  app.exit(0);
}

/*
 * 反向：页面点她 → 转给汐那边（21 号 §15.4）。
 *
 * 这里**不做业务判断**：白名单、频率护栏、要不要算 mood 全在汐侧
 * （`Live2dPetServer.handleInbound()` + `Live2dInteract`），窗口只管转发。
 */
ipcMain.on('pet:poke', (_event, part) => {
  if (typeof part !== 'string') return;
  // 打一行：不然「点了没反应」时分不清是没点到、还是没连上（20261105 实机踩到）
  if (!petSocket || petSocket.readyState !== WebSocket.OPEN) {
    console.warn(`[pet] 点她（${part}）：状态服务没连上，这次只当没点`);
    return;
  }
  console.log(`[pet] 点她：${part}`);
  try {
    petSocket.send(JSON.stringify({ type: 'poke', part }));
  } catch {
    /* 发送失败只当这次没点，不影响渲染 */
  }
});

/*
 * 鼠标压在她身上时才吃鼠标事件，其余地方照旧穿透（20261105 橘子要「长按拖拽」之后改的）。
 *
 * 为什么得这么绕：窗口默认 `setIgnoreMouseEvents(true)`，那条路下 mousedown 根本到不了页面，
 * 「按住她拖」无从谈起。`forward: true` 让穿透状态下仍能收到 mousemove，页面才有机会报
 * 「鼠标到她身上了」——我们也只在这时才让窗口吃鼠标；离开她身体就还回去，不挡他点桌面。
 */
ipcMain.on('pet:hover', (_event, inside) => {
  if (!petWindow || petWindow.isDestroyed()) return;
  if (clickable) return; // 手动「锁定可点」模式由快捷键说了算，别自动抢
  petWindow.setIgnoreMouseEvents(!inside, { forward: true });
});

/** 长按拖动：页面给屏幕坐标增量，这里挪窗口（比原生 app-region 好在不吞点击） */
ipcMain.on('pet:dragmove', (_event, delta) => {
  if (!petWindow || petWindow.isDestroyed()) return;
  const dx = Number(delta && delta.dx) || 0;
  const dy = Number(delta && delta.dy) || 0;
  if (!dx && !dy) return;
  const [x, y] = petWindow.getPosition();
  const [w, h] = petWindow.getSize();
  // 别让她被拖到屏幕外（20261105：实机上拖到了 -287，半个身子在屏幕左边外面）
  const { workArea } = screen.getDisplayMatching(petWindow.getBounds());
  const nx = Math.max(workArea.x, Math.min(workArea.x + workArea.width - w, x + dx));
  const ny = Math.max(workArea.y, Math.min(workArea.y + workArea.height - h, y + dy));
  petWindow.setPosition(Math.round(nx), Math.round(ny));
});

ipcMain.on('pet:report', (_event, payload) => {
  const kind = payload && typeof payload.kind === 'string' ? payload.kind : '';
  const detail = payload && typeof payload.payload === 'string' ? payload.payload : '';
  if (kind === 'error') console.error(`[pet] 页面报错：${detail}`);
  report(kind, detail);
});

/** 右键她：弹菜单（弹出前临时让她可获焦，否则 Menu 在不可聚焦窗口上弹不出来） */
ipcMain.on('pet:menu', () => {
  if (!petWindow || petWindow.isDestroyed()) return;
  const wasFocusable = petWindow.isFocusable();
  try {
    if (!wasFocusable) petWindow.setFocusable(true);
    Menu.buildFromTemplate(petMenuTemplate(petWindow)).popup({
      window: petWindow,
      callback: () => {
        if (!wasFocusable && petWindow && !petWindow.isDestroyed()) petWindow.setFocusable(false);
      },
    });
  } catch (error) {
    console.warn(`[pet] 右键菜单弹不出来：${error instanceof Error ? error.message : String(error)}`);
    if (!wasFocusable && petWindow && !petWindow.isDestroyed()) petWindow.setFocusable(false);
  }
});

app.whenReady().then(async () => {
  protocol.handle('pet', handlePetRequest);
  petWindow = createWindow();
  if (!SELFTEST) createTray(petWindow);

  /*
   * 20261105：`Ctrl+Shift+P`「切穿透 / 可拖动」那条去掉了。
   * 现在默认就是穿透，按住她就能拖（见 pet:hover / pet:dragmove），那套切换只会多出一个
   * 黑框提示和一层理解成本——橘子的原话：「正常是透传模式，不透传模式的那个黑框就不要了」。
   * `applyClickable()` 留着给自检用，平时没人调用。
   */

  // 退出：没有这个键，桌宠在桌面上就是「关不掉」（无边框 + 不进任务栏 + 默认穿透）

  // 退出：没有这个键，桌宠在桌面上就是「关不掉」（无边框 + 不进任务栏 + 默认穿透）
  const quitRegistered = globalShortcut.register(QUIT_ACCELERATOR, () => {
    console.log('[pet] 收到退出快捷键，关闭桌宠');
    app.quit();
  });
  if (quitRegistered) {
    console.log(`[pet] 快捷键 ${QUIT_ACCELERATOR.replace('CommandOrControl', 'Ctrl')} = 退出桌宠`);
  } else {
    console.warn(`[pet] 退出快捷键 ${QUIT_ACCELERATOR} 注册失败（被别的程序占了？）`);
  }
  console.log(
    `[pet] 互动 ${INTERACT_ENABLED ? '已开（点她会演）' : '关着（要开就把 LIVE2D_PET_INTERACT_ENABLED=true）'}`,
  );

  if (SELFTEST) {
    setTimeout(() => {
      if (reports.loaded || reports.error !== null) return;
      console.error('[pet selftest] 失败：10 秒内页面没有回报（模型没加载完？）');
      app.exit(1);
    }, 10_000);
  }

  /*
   * 批次 C 自检：真给她塞一句「说话」，看气泡元素是不是显示出来了。
   * 只验显示层（文字进 DOM、class 加上、不是 opacity:0），嘴上动没动另有一条 selftest。
   */
  if (SELFTEST_BUBBLE) {
    setTimeout(async () => {
      petWindow.webContents.send('pet:frame', {
        type: 'speak',
        durationMs: 4000,
        text: '自检：这一句就是桌面上的气泡',
      });
      await new Promise((resolve) => setTimeout(resolve, 900));
      const info = await petWindow.webContents
        .executeJavaScript(
          `(() => {
             const b = document.getElementById('bubble');
             return { shown: b.classList.contains('show'), text: b.textContent, opacity: getComputedStyle(b).opacity };
           })()`,
        )
        .catch(() => null);
      console.log(`[pet] 气泡状态 ${JSON.stringify(info)}`);
      if (info && info.shown && info.text && Number(info.opacity) > 0.5) {
        console.log('[pet selftest] 气泡通过');
        void saveShotThenExit();
      } else {
        console.error('[pet selftest] 气泡没出来');
        app.exit(1);
      }
    }, 2500);
  }

  /*
   * 批次 C 自检：真让她走一段，看窗口坐标是不是真动了、有没有沉到底边。
   * 走的时间按距离算（最长约 5 秒），所以等 6 秒再看结果。
   */
  if (SELFTEST_ROAM) {
    setTimeout(() => {
      const before = petWindow.getBounds();
      roamEnabled = true;
      roam(petWindow);
      setTimeout(() => {
        const after = petWindow.getBounds();
        const moved = Math.abs(after.x - before.x);
        const { workArea } = screen.getDisplayMatching(after);
        const bottomGap = workArea.y + workArea.height - (after.y + after.height);
        console.log(
          `[pet] 走了一段：x ${before.x} → ${after.x}（${moved}px），y ${before.y} → ${after.y}，离底边 ${bottomGap}px`,
        );
        if (moved >= 20 && (bottomGap <= 4 || after.y === before.y)) {
          console.log(
            after.y === before.y
              ? '[pet selftest] 走路通过（她本来就不在底边，按他放的位置横着走）'
              : '[pet selftest] 贴边走通过',
          );
          app.exit(0);
        } else {
          console.error('[pet selftest] 没走起来或没贴住底边');
          app.exit(1);
        }
      }, 6000);
    }, 1500);
  }

  // 第 7 步自检：鼠标一动视线跟不跟（l2d 自己带 followPointer，验的是它真的在工作）
  if (SELFTEST_LOOK) {
    setTimeout(async () => {
      const read = (id) =>
        petWindow.webContents
          .executeJavaScript(`window.__petReadParam?.('${id}') ?? null`)
          .catch(() => null);
      const before = { eye: await read('ParamEyeBallX'), angle: await read('ParamAngleX') };
      await petWindow.webContents
        .executeJavaScript(
          `(() => {
             const c = document.getElementById('stage');
             const r = c.getBoundingClientRect();
             document.dispatchEvent(new MouseEvent('mousemove', {
               clientX: r.left + r.width * 0.02,
               clientY: r.top + r.height * 0.15,
               bubbles: true,
             }));
             return true;
           })()`,
        )
        .catch(() => false);
      await new Promise((resolve) => setTimeout(resolve, 600));
      const after = { eye: await read('ParamEyeBallX'), angle: await read('ParamAngleX') };
      const moved =
        Math.abs((after.eye ?? 0) - (before.eye ?? 0)) > 0.02 ||
        Math.abs((after.angle ?? 0) - (before.angle ?? 0)) > 0.02;
      console.log(
        `[pet] 视线参数 before eye=${before.eye} angle=${before.angle} → after eye=${after.eye} angle=${after.angle}`,
      );
      if (moved) {
        console.log('[pet selftest] 视线跟随通过（l2d 自带的 followPointer）');
        app.exit(0);
      } else {
        console.error('[pet selftest] 视线没动（followPointer 没生效 / 参数被盖住？）');
        app.exit(1);
      }
    }, 2500);
  }

  // 第 7 步自检：切到可点模式，真的朝模型点一下，看页面有没有播动作
  if (SELFTEST_TAP) {
    setTimeout(async () => {
      applyClickable(petWindow, true);
      const [w, h] = petWindow.getSize();
      // 用页面报上来的命中区挑点：点「身体」的正中间，别盲猜坐标
      const bounds = await petWindow.webContents
        .executeJavaScript('window.__petHitAreas ?? null')
        .catch(() => null);
      const body = Array.isArray(bounds) ? bounds.find((item) => item?.name === 'Body') : null;
      if (Array.isArray(bounds)) {
        console.log(`[pet] 命中区：${bounds.map((b) => `${b.name}(${b.x.toFixed(2)},${b.y.toFixed(2)} ${b.w.toFixed(2)}x${b.h.toFixed(2)})`).join(' / ')}`);
      }
      // 用页面里派发 pointerdown 来验「事件 → onTap → TAP_BODY → 页面播放」这段链路：
      // sendInputEvent 在无焦点窗口上不一定合成 pointer 事件，合成事件能稳定验链路。
      // （真实鼠标能不能点到，靠 applyClickable 的 setIgnoreMouseEvents(false) + no-drag 保证，只能人工验）
      const tapAt = (ratioX, ratioY) =>
        petWindow.webContents
          .executeJavaScript(
            `(() => {
               const c = document.getElementById('stage');
               const r = c.getBoundingClientRect();
               const x = r.left + r.width * ${ratioX};
               const y = r.top + r.height * ${ratioY};
               document.dispatchEvent(new PointerEvent('pointerdown', {
                 clientX: x, clientY: y, bubbles: true, pointerId: 1, pointerType: 'mouse',
               }));
               return { x: Math.round(x), y: Math.round(y) };
             })()`,
          )
          .catch((error) => console.warn(`[pet] 模拟点击失败：${error}`));

      // 点身体（模型自己播 TapBody）→ 歇一下 → 点头（我们补抬头 + 复位）
      await tapAt(body ? body.x + body.w / 2 : 0.5, body ? body.y + body.h / 2 : 0.62);
      await new Promise((resolve) => setTimeout(resolve, 700));
      const head = Array.isArray(bounds) ? bounds.find((item) => item?.name === 'Head') : null;
      await tapAt(head ? head.x + head.w / 2 : 0.5, head ? head.y + head.h / 2 : 0.12);
      setTimeout(() => {
        if (tapSeen) {
          console.log('[pet selftest] 点击互动通过');
          app.exit(0);
        } else {
          console.error('[pet selftest] 点了没反应（互动开关没开？还是命中区打偏了）');
          app.exit(1);
        }
      }, 1500);
    }, 2800);
  }

  // 第 6 步自检：程序内连着切两次，确认 setIgnoreMouseEvents / setFocusable / 页面提示都不炸
  if (SELFTEST_TOGGLE) {
    setTimeout(() => {
      applyClickable(petWindow, true);
      setTimeout(() => {
        applyClickable(petWindow, false);
        console.log('[pet selftest] 穿透 ↔ 可拖动 两次切换通过');
        app.exit(0);
      }, 400);
    }, 1500);
  }
});

app.on('window-all-closed', () => {
  app.quit();
});

// 退出时把快捷键还回系统，不然它一直占着 Ctrl+Shift+P
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});
