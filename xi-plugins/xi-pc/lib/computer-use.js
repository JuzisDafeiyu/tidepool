// @ts-check
/**
 * Computer Use 循环（"把一件电脑上的事交给她，她看屏幕一步步做"）
 *
 * 这是旧设计 `md/archive/电脑控制PC/电脑控制PC.md` 第 4.4 节「视觉闭环层」的落地：
 *   截图 → 模型看画面 → 输出**一个**动作 → 执行 → 再截图 → 循环。
 *
 * **不是** Anthropic/OpenAI 那个 hosted Computer Use 工具本身——那需要单独的视觉模型
 * 与 API，而且会把他的桌面截图发到外面。这里用 dsh 自己的 `llm` + `attachments`：
 * 截图存成附件、以 user 消息喂给当前模型，模型只负责「下一步做什么」。
 *
 * 硬约束（设计阶段定死，不许放宽）：
 *   - 每步只允许一个动作；
 *   - 步数上限默认 15，到顶就停并汇报进展；
 *   - 连续两步画面没变化 → 判失败，不硬试；
 *   - 允许模型输出「卡住了 / 要你决定」；
 *   - 删除文件、装程序、改系统设置、支付、命令行一律不做。
 *
 * 这个模块不直接调宿主：capture / input / attachments / callModel / guard / audit 全部注入，
 * 离线可以用假截图、假规划器验完。
 */
import { createHash } from 'node:crypto';

/** 规划器的系统提示词：只谈「手和眼睛」，不抢她的人格 */
export const COMPUTER_USE_SYSTEM_PROMPT = [
  '你是汐的手和眼睛，在帮她操作一台 Windows 电脑。你看不到真实鼠标，只能靠截图判断。',
  '每一步只输出一个动作，严格输出 JSON，不要代码块、不要解释、不要输出多个动作。',
  '动作格式：',
  '- {"action":"click","x":0~1000,"y":0~1000,"note":"为什么点这里"}',
  '- {"action":"double_click","x":..,"y":..}',
  '- {"action":"right_click","x":..,"y":..}',
  '- {"action":"drag","x":起点,"y":起点,"x2":终点,"y2":终点}',
  '- {"action":"move","x":..,"y":..}',
  '- {"action":"scroll","x":..,"y":..,"delta":正数向下}',
  '- {"action":"type_text","text":"要输入的文字"}',
  '- {"action":"press_key","keys":"ctrl+s"}',
  '- {"action":"wait","ms":800}',
  '- {"action":"done","text":"做完了的一句话总结"}',
  '- {"action":"ask","text":"需要他决定/我做不了的问题"}',
  '坐标一律用 0~1000 的相对值：左上角 (0,0)，右下角 (1000,1000)。',
  '规则：先看清楚再动；点之前先用 note 说清点的是哪个元素；一次只做一步；不要连点。',
  '做不到、界面不认识、需要密码 / 验证码 / 支付 / 删除 / 安装 / 改系统设置 / 命令行 → 用 ask，不要硬试。',
  '如果画面和上一步一模一样，说明上一步可能没生效：换个办法，或 ask。',
  '不要声称自己「已经完成」除非真的看到了结果；不要编造界面内容。',
].join('\n');

/** 允许的动作（执行器只认这些；多一个都不行） */
const ACTIONS = new Set([
  'click',
  'double_click',
  'right_click',
  'drag',
  'move',
  'scroll',
  'type_text',
  'press_key',
  'wait',
  'done',
  'ask',
]);

/**
 * 把模型输出解析成一个动作；容忍代码块与前后废话。
 * @param {string} raw
 * @returns {{ok:true, action:string, [key:string]:any} | {ok:false, reason:string}}
 */
export function parseComputerAction(raw) {
  const cleaned = String(raw ?? '')
    .replace(/```(?:json)?/gi, '')
    .replace(/```/g, '')
    .trim();

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return { ok: false, reason: '模型没有给出 JSON 动作' };
  }

  /** @type {any} */
  let parsed;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return { ok: false, reason: '模型给的 JSON 读不出来' };
  }

  const action = normalizeAction(parsed?.action);
  if (!action || !ACTIONS.has(action)) {
    return { ok: false, reason: `不认识的动作：${String(parsed?.action ?? '（空）')}` };
  }

  const pointActions = new Set(['click', 'double_click', 'right_click', 'move', 'scroll']);
  if (pointActions.has(action)) {
    const point = readPoint(parsed);
    if (!point) return { ok: false, reason: `${action} 需要 x / y 相对坐标` };
    return { ok: true, action, ...point, note: clip(parsed?.note, 120) };
  }

  if (action === 'drag') {
    const from = readPoint(parsed);
    const x2 = Number(parsed?.x2);
    const y2 = Number(parsed?.y2);
    if (!from || !Number.isFinite(x2) || !Number.isFinite(y2)) {
      return { ok: false, reason: 'drag 需要起点 x/y 和终点 x2/y2' };
    }
    return {
      ok: true,
      action,
      ...from,
      x2,
      y2,
      note: clip(parsed?.note, 120),
    };
  }

  if (action === 'type_text') {
    const text = String(parsed?.text ?? '').trim();
    if (!text) return { ok: false, reason: 'type_text 没有给要输入的文字' };
    return { ok: true, action, text: text.slice(0, 2000) };
  }

  if (action === 'press_key') {
    const keys = String(parsed?.keys ?? '').trim();
    if (!keys) return { ok: false, reason: 'press_key 没有给按键' };
    return { ok: true, action, keys: keys.slice(0, 60) };
  }

  if (action === 'wait') {
    const ms = Number(parsed?.ms ?? 800);
    return { ok: true, action, ms: Math.min(Math.max(Math.round(Number.isFinite(ms) ? ms : 800), 50), 5000) };
  }

  // done / ask
  return {
    ok: true,
    action,
    text: clip(parsed?.text ?? parsed?.summary ?? parsed?.note, 300),
  };
}

/** @param {any} raw */
function normalizeAction(raw) {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');

  if (value === 'left_click' || value === 'click') return 'click';
  if (value === 'double_click' || value === 'doubleclick') return 'double_click';
  if (value === 'right_click' || value === 'rightclick') return 'right_click';
  if (value === 'left_click_drag' || value === 'drag') return 'drag';
  if (value === 'mouse_move' || value === 'move') return 'move';
  if (value === 'scroll' || value === 'scroll_down' || value === 'scroll_up') return 'scroll';
  if (value === 'type' || value === 'type_text' || value === 'typewrite') return 'type_text';
  if (value === 'key' || value === 'press_key' || value === 'keypress') return 'press_key';
  if (value === 'wait' || value === 'sleep') return 'wait';
  if (value === 'done' || value === 'finish' || value === 'completed') return 'done';
  if (value === 'ask' || value === 'help' || value === 'stuck') return 'ask';
  return '';
}

/** @param {any} parsed */
function readPoint(parsed) {
  const x = Number(parsed?.x);
  const y = Number(parsed?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/** @param {any} value @param {number} max */
function clip(value, max) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * 拼这一步给规划器的文字（截图单独作为 image 附件）
 * @param {{task:string, step:number, maxSteps:number, width:number, height:number, history:string[], lastResult:string, screenChanged:boolean}} input
 */
export function buildStepPrompt(input) {
  const lines = [
    `【要做的事】${input.task}`,
    `【这是第 ${input.step} / ${input.maxSteps} 步】`,
    `【屏幕】${input.width}x${input.height} 物理像素；坐标用 0~1000 相对值。`,
  ];

  if (input.history.length > 0) {
    lines.push('【前面几步】', ...input.history);
  }
  if (input.lastResult) {
    lines.push(`【上一步结果】${input.lastResult}`);
  }
  if (input.screenChanged === false) {
    lines.push('【注意】画面和上一步一模一样，上一步可能没生效。');
  }

  lines.push('现在只输出下一步动作的 JSON。');
  return lines.join('\n');
}

/**
 * 跑一轮 computer use。
 *
 * @param {{
 *   task:string, sessionId:string, maxSteps:number,
 *   capture:()=>Promise<{png:Buffer,width:number,height:number,path:string}>,
 *   input:any, attachments:any, callModel:(messages:any[])=>Promise<string>,
 *   guard:any, audit:any, logger:any,
 *   taskTimeoutMs?:number, onStep?:(info:any)=>void,
 * }} options
 * @returns {Promise<{ok:true, summary:string, steps:number} | {ok:false, asked?:boolean, reason:string, steps:number, lastDetail?:string}>}
 */
export async function runComputerUse(options) {
  const { task, sessionId, capture, input, attachments, callModel, guard, audit, logger } = options;
  const maxSteps = Math.min(Math.max(Math.round(Number(options.maxSteps) || 1), 1), 15);
  const timeoutMs = Math.max(30_000, Number(options.taskTimeoutMs) || 180_000);
  const startedAt = Date.now();

  /** @type {string[]} */
  const history = [];
  /** @type {string|null} */
  let lastHash = null;
  let unchanged = 0;
  let lastDetail = '';
  let steps = 0;

  if (!attachments?.saveImage) {
    return { ok: false, reason: '宿主没接附件服务，我看不了截图', steps: 0 };
  }

  for (let step = 1; step <= maxSteps; step += 1) {
    if (Date.now() - startedAt > timeoutMs) {
      return { ok: false, reason: `这一趟超过 ${Math.round(timeoutMs / 1000)} 秒了，先停`, steps };
    }

    const denied = guard?.check?.(sessionId);
    if (denied) return { ok: false, reason: denied, steps, lastDetail };

    /** @type {any} */
    let shot;
    try {
      shot = await capture();
    } catch (error) {
      return { ok: false, reason: `截图失败：${String(error?.message ?? error)}`, steps, lastDetail };
    }

    const hash = createHash('sha1').update(shot.png).digest('hex');
    const changed = lastHash === null ? true : hash !== lastHash;
    if (!changed) unchanged += 1;
    else unchanged = 0;
    lastHash = hash;

    if (unchanged >= 2) {
      return {
        ok: false,
        reason: '画面连续两步没变化，可能点空了 / 卡住了，我先停下',
        steps,
        lastDetail,
      };
    }

    /** @type {any} */
    let imageRef;
    try {
      imageRef = await attachments.saveImage({
        data: shot.png,
        mediaType: 'image/png',
        name: `pc-use-${Date.now()}-${step}.png`,
      });
    } catch (error) {
      return { ok: false, reason: `截图存不进附件：${String(error?.message ?? error)}`, steps, lastDetail };
    }

    const prompt = buildStepPrompt({
      task,
      step,
      maxSteps,
      width: shot.width,
      height: shot.height,
      history: history.slice(-6),
      lastResult: lastDetail,
      screenChanged: changed,
    });

    /** @type {string} */
    let raw;
    try {
      raw = await callModel([
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image', attachment: imageRef },
          ],
        },
      ]);
    } catch (error) {
      return { ok: false, reason: `这一步问模型失败：${String(error?.message ?? error)}`, steps, lastDetail };
    }

    const plan = parseComputerAction(raw);
    if (!plan.ok) {
      return { ok: false, reason: `我没看懂自己下一步（${plan.reason}）`, steps, lastDetail };
    }

    if (plan.action === 'done') {
      const summary = plan.text || '做完了';
      await safeAudit(audit, { sessionId, action: 'use_computer', args: { step, action: 'done' }, success: true, detail: summary });
      options.onStep?.({ step, action: 'done', detail: summary });
      return { ok: true, summary, steps: step };
    }

    if (plan.action === 'ask') {
      const reason = plan.text || '这一步我需要他来决定';
      await safeAudit(audit, { sessionId, action: 'use_computer', args: { step, action: 'ask' }, success: false, detail: reason });
      options.onStep?.({ step, action: 'ask', detail: reason });
      return { ok: false, asked: true, reason, steps: step, lastDetail };
    }

    steps = step;
    try {
      lastDetail = await executeAction(plan, input);
    } catch (error) {
      const message = String(error?.message ?? error);
      await safeAudit(audit, {
        sessionId,
        action: 'use_computer',
        args: { step, action: plan.action },
        success: false,
        detail: message,
      });
      return { ok: false, reason: `第 ${step} 步没做成：${message}`, steps, lastDetail };
    }

    history.push(`第 ${step} 步：${plan.action} → ${lastDetail}`);
    await safeAudit(audit, {
      sessionId,
      action: 'use_computer',
      args: { step, action: plan.action, text: plan.text },
      success: true,
      detail: lastDetail,
    });
    options.onStep?.({ step, action: plan.action, detail: lastDetail });
  }

  return {
    ok: false,
    reason: `已经走了 ${maxSteps} 步还没完，先停在这儿`,
    steps,
    lastDetail,
  };
}

/**
 * 执行一个动作（只认白名单动作）
 * @param {any} plan
 * @param {any} input
 */
export async function executeAction(plan, input) {
  switch (plan.action) {
    case 'click':
      return await input.click({ x: plan.x, y: plan.y });
    case 'double_click':
      return await input.click({ x: plan.x, y: plan.y }, { count: 2 });
    case 'right_click':
      return await input.click({ x: plan.x, y: plan.y }, { button: 'right' });
    case 'move':
      return await input.move({ x: plan.x, y: plan.y });
    case 'scroll':
      return await input.scroll({ x: plan.x, y: plan.y }, plan.delta ?? 480);
    case 'drag':
      return await input.drag({ x: plan.x, y: plan.y }, { x: plan.x2, y: plan.y2 });
    case 'type_text':
      return await input.typeText(plan.text);
    case 'press_key':
      return await input.pressKey(plan.keys);
    case 'wait':
      await new Promise((resolve) => setTimeout(resolve, plan.ms ?? 800));
      return `等了 ${plan.ms ?? 800} 毫秒`;
    default:
      throw new Error(`执行器不认识的动作：${String(plan.action)}`);
  }
}

/** @param {any} audit @param {any} entry */
async function safeAudit(audit, entry) {
  try {
    await audit?.write?.(entry);
  } catch {
    // 审计失败不影响动作
  }
}