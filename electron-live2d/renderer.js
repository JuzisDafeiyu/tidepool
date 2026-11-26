/**
 * 桌宠渲染页 —— 大肥鱼（Coopanion whale 分件模型，canvas 2D）
 *
 * 换掉了原来的 `l2d` + Haru `.moc3`：素材是 Coopanion 的 whale 形象包，
 * 渲染逻辑在 `whale-figure.js`（自己写的，不是它的 AGPL 代码）。
 *
 * 状态来源与 21 号一致，`pet-server` 那边一行没改：
 *   - `{type:'speak', durationMs}` / `{type:'speak-end'}` → 口型
 *   - `PetFrame`（expression / head / body / energy / …）      → 表情、抬头、身体倾斜、呼吸快慢
 *   - `{type:'ping'}` 30 秒一次                                → 心跳，45 秒收不到显示「离线」
 *
 * 本页自己生成的：眨眼（2.5~5.5 秒随机）、呆毛 / 鳍 / 尾巴微摆、呼吸。
 * 页面依旧只读：不写库、不改对话。
 */
import { loadWhale } from './whale-figure.js';

const canvas = document.getElementById('stage');
const statusEl = document.getElementById('status');
const bubbleEl = document.getElementById('bubble');
// willReadFrequently：悬停判定每 60ms getImageData 探一个像素，不声明的话每次都从 GPU 读回，会抖
const ctx = canvas.getContext('2d', { willReadFrequently: true });

/** 离线判定：心跳 30 秒一次，1.5 倍 = 45 秒收不到就算掉线（21 号 §五） */
const OFFLINE_MS = 45_000;

let fig = null;
let lastMs = performance.now();
let t = 0;

/**
 * 她穿什么：配色（8 套）× 服装（3 套）。
 * 页面只是执行者——谁来决定由宿主那边说（`PetFrame.look`），
 * URL 上带 `?scheme=&outfit=` 是给 whale-lab 试验页用的。
 */
const LOOK_BASE = 'models/whale/';
const urlLook = new URLSearchParams(location.search);
let look = {
  scheme: urlLook.get('scheme') || 'deepseek',
  outfit: urlLook.get('outfit') || 'maid',
};
/** 换装是异步的：同一时间只载一套，载的过程中又变了就记一笔，载完接着切 */
let lookBusy = false;
/** @type {{scheme: string, outfit: string}|null} */
let lookNext = null;

/**
 * 换一套（配色 / 服装）。载失败**保留现在这套**，不黑屏、不假装换好了。
 * @param {{scheme?: string, outfit?: string}} next
 */
async function applyLook(next) {
  const scheme = String(next?.scheme || look.scheme);
  const outfit = String(next?.outfit || look.outfit);
  if (scheme === look.scheme && outfit === look.outfit) return;
  if (lookBusy) {
    lookNext = { scheme, outfit };
    return;
  }
  lookBusy = true;
  try {
    const nextFig = await loadWhale(LOOK_BASE, { scheme, outfit });
    fig = nextFig;
    look = { scheme, outfit };
    console.log(
      `[pet] 换装：${scheme} × ${outfit} · ${fig.parts.length} 个部件 · 缺图 ${fig.missing.length ? fig.missing.join(',') : '无'}`,
    );
    ready();
  } catch (error) {
    console.warn(`[pet] 换装失败（${scheme} × ${outfit}）：${error?.message ?? error}`);
  } finally {
    lookBusy = false;
    if (lookNext) {
      const pending = lookNext;
      lookNext = null;
      void applyLook(pending);
    }
  }
}

/** 眨眼 */
let blinkAt = -1;
let nextBlink = 2.5 + Math.random() * 3;

/** 说话到什么时候（毫秒） */
let speakUntil = 0;
let spokeLogged = false;

/**
 * 气泡（批次 C）：她说一句话，头顶冒一句。
 *
 * 只显示「她刚说的这一句」——不是把 QQ 搬上桌面，也不做输入框。
 * 长句截到 200 字（再长他自然去 QQ 看），空话不冒。
 */
let bubbleUntil = 0;
function showBubble(text, ms) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  bubbleEl.textContent = clean.slice(0, 200);
  bubbleEl.classList.add('show');
  bubbleUntil = performance.now() + Math.max(1200, Number(ms) || 3000);
  return true;
}

/** 心跳 / 离线 */
let lastMsgAt = performance.now();
let offlineShown = false;

/** 汐推过来的状态（缺字段时用默认值，不是崩溃） */
const state = {
  expression: 'neutral',
  head: 0,
  body: 0,
  energy: 0.5,
  look: [0, 0],
};

/** 画布尺寸只打一次日志（排查缩放用） */
let dbgLogged = false;

/** 被拎起来：target 是主进程推的状态，amte 是平滑后的值（0~1） */
let dragTarget = 0;
let dragAmt = 0;
/** 走路：同上，外加步态相位 */
let walkTarget = 0;
let walkAmt = 0;
let walkPhase = 0;
/** 走路方向（+1 右 / -1 左）：身体朝那边倾一点点 */
let walkDir = 1;

/** 她注意到他在干什么（34 号 R0）；null = 没注意到 / 采集关着 */
let attention = null;
/** 收到注意力的时刻：`watching` 只演 1.5 秒就回落，不做成一直瞪着眼 */
let attentionAt = 0;
/** 「她看一眼」的时效：超过这么久就当记不清了（10 分钟），不会一直挂着表情 */
const ATTENTION_TTL_MS = 10 * 60 * 1000;

function fail(message) {
  statusEl.hidden = false;
  statusEl.textContent = `桌宠起不来：${message}`;
  console.error(`[pet] ${message}`);
  window.pet?.report('error', message);
}

function ready() {
  statusEl.hidden = true;
  window.pet?.report('loaded', '');
}

/** 画布按 devicePixelRatio 放大（21 号 §七 坑 3：窗口宽高已是 DIP，这里只按 dpr 放大） */
function resize() {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
}

/** 表情语义：汐侧给什么就用什么，认不出的回落 neutral */
const EXPRESSIONS = new Set(['neutral', 'happy', 'sleep', 'surprised', 'dizzy', 'drag']);

window.addEventListener('error', (e) => fail(e.message || '未知脚本错误'));
window.addEventListener('unhandledrejection', (e) => fail(String(e.reason?.message ?? e.reason ?? '未知异步错误')));

async function main() {
  if (!window.pet) {
    console.warn('[pet] preload 没生效：页面照常渲染，但没有上报通道');
  }

  resize();
  window.addEventListener('resize', resize);

  try {
    // 素材不进 Git（.gitignore 挡 models/），路径相对本页：pet://app/models/whale/
    fig = await loadWhale(LOOK_BASE, look);
  } catch (error) {
    fail(`大肥鱼模型加载失败：${error?.message ?? error}`);
    return;
  }

  console.log(
    `[pet] 渲染完成 · 大肥鱼 ${fig.parts.length} 个部件 · 缺图 ${fig.missing.length ? fig.missing.join(',') : '无'}`,
  );
  ready();

  // ---- 收汐的状态 ----
  window.pet?.onFrame((frame) => {
    if (!frame || typeof frame !== 'object') return;
    // 只更新时间戳；「离线」角标的显隐统一由 loop 按时间判断，避免这里置 flag 后另一边永远收不回去
    lastMsgAt = performance.now();

    if (frame.type === 'speak') {
      const ms = Number(frame.durationMs) || 0;
      speakUntil = performance.now() + ms;
      if (!spokeLogged) {
        spokeLogged = true;
        console.log(`[pet] 收到她的口型帧（${ms}ms）`);
      }
      // 带文本就冒气泡（私聊回复才有；没文本只动嘴，不冒空泡）
      if (typeof frame.text === 'string') showBubble(frame.text, ms);
      return;
    }
    if (frame.type === 'speak-end') {
      speakUntil = 0;
      return;
    }
    // 34 号：她注意到他在干什么（只给类别，没有任何窗口标题）
    if (frame.type === 'attention') {
      attention = typeof frame.attention === 'string' ? frame.attention : null;
      attentionAt = performance.now();
      return;
    }
    if (frame.type === 'ping') return;

    // 她穿什么（宿主要她换装时推过来；值没变就什么都不做）
    if (frame.look && typeof frame.look === 'object') {
      const nextScheme = typeof frame.look.scheme === 'string' ? frame.look.scheme : '';
      const nextOutfit = typeof frame.look.outfit === 'string' ? frame.look.outfit : '';
      if (nextScheme && nextScheme !== look.scheme) void applyLook({ scheme: nextScheme });
      if (nextOutfit && nextOutfit !== look.outfit) void applyLook({ outfit: nextOutfit });
    }

    // PetFrame：只取这版渲染用得上的字段，其余忽略（不报错）
    if (typeof frame.expression === 'string') {
      state.expression = EXPRESSIONS.has(frame.expression) ? frame.expression : 'neutral';
    } else if (frame.expression === null) {
      state.expression = 'neutral';
    }
    if (typeof frame.head === 'number') state.head = Math.max(-1, Math.min(1, frame.head));
    if (typeof frame.body === 'number') state.body = Math.max(-1, Math.min(1, frame.body));
    if (typeof frame.energy === 'number') state.energy = Math.max(0, Math.min(1, frame.energy));
    if (frame.angle && typeof frame.angle.x === 'number') {
      state.look = [
        Math.max(-1, Math.min(1, frame.angle.x)),
        typeof frame.angle.y === 'number' ? Math.max(-1, Math.min(1, frame.angle.y)) : 0,
      ];
    }
  });

  // ---- 被拎起来（主进程靠窗口 move 反推出来）----
  window.pet?.onDrag((payload) => {
    dragTarget = payload && payload.active ? 1 : 0;
  });

  // ---- 自己走两步（主进程漂移窗口时同步通知）----
  window.pet?.onWalk((payload) => {
    walkTarget = payload && payload.active ? 1 : 0;
    if (payload && payload.dir) walkDir = payload.dir >= 0 ? 1 : -1;
  });

  // ---- 戳她 / 长按拖她 ----
  /*
   * 20261105 改：橘子不要「先按 Ctrl+Shift+P 切可拖动，再拖顶部横条」那一套了，
   * 现在是**直接按住她**：
   *   轻点一下（<200ms）→ 戳她，按位置分头/脸/身；
   *   按住不松 → 进入拖拽，窗口跟着鼠标走，**一直拖到松手为止**。
   *
   * 为什么不用原生 `-webkit-app-region: drag`：那条路径会把 mousedown 吞成窗口拖动，
   * 短按也戳不到她了。这里改成 pointermove 报**屏幕坐标**增量、主进程 setPosition 挪窗——
   * 页面坐标会随窗口一起漂，只有 screenX/screenY 是稳的。
   */
  const LONG_PRESS_MS = 200;
  /** 当前这一次按下（null = 没按着） */
  let press = null;

  /** 鼠标现在是不是压在她身上（alpha 探一下；窗口其他位置要维持穿透） */
  let hoverInside = null;
  let lastProbeAt = 0;
  const probeHover = (event) => {
    if (press) return; // 拖拽/按住期间别收回鼠标，否则手一抖就被掐断
    const now = performance.now();
    if (now - lastProbeAt < 60) return;
    lastProbeAt = now;
    const rect = canvas.getBoundingClientRect();
    const x = Math.round(((event.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width);
    const y = Math.round(((event.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height);
    let inside = false;
    if (x >= 0 && y >= 0 && x < canvas.width && y < canvas.height) {
      try {
        inside = ctx.getImageData(x, y, 1, 1).data[3] > 8;
      } catch {
        inside = false;
      }
    }
    if (inside === hoverInside) return;
    hoverInside = inside;
    window.pet?.hover(inside);
  };
  window.addEventListener('mousemove', probeHover);
  // 整个窗口划出去了（relatedTarget 为空才是真出去，走到别的元素上不算）→ 交还穿透
  window.addEventListener('mouseout', (event) => {
    if (press || event.relatedTarget) return;
    if (hoverInside === false) return;
    hoverInside = false;
    window.pet?.hover(false);
  });

  /** 点在哪个部位：问模型自己的脖子/腰（20261105 第二遍修，原来硬切 45%/75% 全落进「脸」） */
  const partAt = (event) => {
    const rect = canvas.getBoundingClientRect();
    const scale = (canvas.width / 280) * 0.96;
    const regions = fig?.hitRegions?.(canvas.width, canvas.height, scale) ?? null;
    const yDev = (event.clientY - rect.top) * (canvas.height / Math.max(1, rect.height));
    if (!regions) return 'body';
    return yDev < regions.headEnd ? 'head' : yDev < regions.faceEnd ? 'face' : 'body';
  };

  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    press = {
      id: event.pointerId,
      sx: event.screenX,
      sy: event.screenY,
      dragging: false,
      timer: setTimeout(() => {
        if (!press) return;
        press.dragging = true;
        console.warn('[pet] 长按：开始拖她');
      }, LONG_PRESS_MS),
    };
  });

  window.addEventListener('pointermove', (event) => {
    if (!press || event.pointerId !== press.id || !press.dragging) return;
    const dx = event.screenX - press.sx;
    const dy = event.screenY - press.sy;
    if (!dx && !dy) return;
    press.sx = event.screenX;
    press.sy = event.screenY;
    window.pet?.dragMove({ dx, dy });
  });

  const endPress = (event, isUp) => {
    if (!press || event.pointerId !== press.id) return;
    clearTimeout(press.timer);
    const wasDragging = press.dragging;
    press = null;
    if (wasDragging) {
      console.warn('[pet] 松手：拖拽结束');
      return;
    }
    if (!isUp) return; // pointercancel 掉的短按不算数
    const part = partAt(event);
    // warn 而不是 log：主进程只转发 level>=1 的控制台消息，「点了到底有没有点到」要靠它看出来
    console.warn(`[pet] 点她：${part}`);
    window.pet?.poke(part);
  };
  window.addEventListener('pointerup', (event) => endPress(event, true));
  window.addEventListener('pointercancel', (event) => endPress(event, false));

  // 右键她：交给主进程弹菜单（藏起来 / 自己走两步 / 换衣换色 / 退出）
  window.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    window.pet?.contextMenu?.();
  });

  requestAnimationFrame(loop);
}

function loop(now) {
  const dt = Math.min(0.05, (now - lastMs) / 1000);
  lastMs = now;
  t += dt;

  // 气泡到点收起来（说话时长 + 一点余量）
  if (bubbleUntil && now > bubbleUntil) {
    bubbleEl.classList.remove('show');
    bubbleUntil = 0;
  }

  // 眨眼：2.5~5.5 秒一次，闭约 110ms
  let blink = 1;
  if (blinkAt < 0 && t > nextBlink) blinkAt = t;
  if (blinkAt >= 0) {
    const k = (t - blinkAt) / 0.11;
    if (k >= 1) {
      blinkAt = -1;
      nextBlink = t + 2.5 + Math.random() * 3;
    } else {
      blink = k < 0.5 ? 1 - 2 * k : 2 * k - 1;
    }
  }

  // 呼吸：活力高 → 快而深（3.2 秒），活力低 → 慢而浅（4.6 秒）（21 号 §六）
  const period = 4.6 - state.energy * 1.4;
  const breath = Math.sin((t / period) * Math.PI * 2) * 0.5 + 0.5;

  // 口型：说话期间按 11Hz 开合
  const talking = now < speakUntil;
  const talk = talking ? 0.55 + 0.45 * Math.abs(Math.sin(t * 11)) : 0;

  // 离线角标：45 秒没有心跳 / 状态就明说（不黑屏假装正常）；收到帧后按时间自动收起
  const silentMs = now - lastMsgAt;
  if (!offlineShown && silentMs > OFFLINE_MS) {
    offlineShown = true;
    statusEl.hidden = false;
    statusEl.textContent = '离线：没收到她的状态（机器人没开或 ws 没连上）';
  } else if (offlineShown && silentMs <= OFFLINE_MS) {
    offlineShown = false;
    statusEl.hidden = true;
  }

  // 被拎 / 走路都是「有过渡的」，别一下跳过去（突兀得像掉帧）
  dragAmt += (dragTarget - dragAmt) * Math.min(1, dt * 9);
  walkAmt += (walkTarget - walkAmt) * Math.min(1, dt * 6);
  if (walkAmt > 0.05) walkPhase += dt * 6.5;

  /*
   * 34 号 R0：她注意到了他在干什么。
   * 克制三原则：① **不覆盖心情**——mood 已经给了表情时优先 mood；② `watching` 只演 1.5 秒就回落，
   * 不做成一直瞪着眼；③ `gaming` / `chatting` 不表态（皱眉就是审问），`away` 不许低头（不是冷落）。
   */
  let attentionExpr = null;
  let attentionHead = 0;
  // 她「看一眼」是有时效的：10 分钟后就不装了（不是一直挂着笑），这更像人
  const attentionValid = attention !== null && now - attentionAt < ATTENTION_TTL_MS;
  const attentionFresh = now - attentionAt < 1500;
  if (attentionValid && attention === 'working') {
    attentionExpr = 'happy'; // 陪着
    attentionHead = 0.3;
  } else if (attentionValid && attention === 'watching' && attentionFresh) {
    attentionExpr = 'surprised'; // 好奇一下
    attentionHead = 0.15;
  }

  // 被拎时强制演 drag 表情（素材里只有这一个「被拎」表情）；
  // 其次是心情；心情平淡（neutral）时才让「注意」说话
  const baseExpr = state.expression !== 'neutral' ? state.expression : attentionExpr || 'neutral';
  const expression = dragAmt > 0.2 ? 'drag' : baseExpr;
  // 抬头取两者较大：心情低头时她也会因为「看到你在忙」抬起来一点
  const headAngle = attentionHead ? Math.max(state.head, attentionHead) : state.head;

  // 模型等比填满窗口宽度（view 是 280×280 正方形，窗口 400×560 竖长，宽度是限制项）
  const base = (canvas.width / 280) * 0.96;

  fig.render(ctx, {
    t,
    breath,
    blink,
    talk,
    expression,
    headAngle,
    // 走路时朝前进方向轻微前倾
    bodyTilt: state.body + walkDir * walkAmt * 0.15,
    look: state.look,
    drag: dragAmt,
    walk: walkAmt,
    walkPhase,
    scale: base,
  });

  // 一次性把画布与缩放打出来（排查「模型偏小 / 偏上」用）
  if (!dbgLogged) {
    dbgLogged = true;
    const r = canvas.getBoundingClientRect();
    console.log(
      `[pet] 画布 ${canvas.width}x${canvas.height}（CSS ${Math.round(r.width)}x${Math.round(r.height)}）` +
        ` · dpr ${window.devicePixelRatio} · scale ${base.toFixed(2)}`,
    );
  }

  requestAnimationFrame(loop);
}

main().catch((error) => fail(String(error?.message ?? error)));
