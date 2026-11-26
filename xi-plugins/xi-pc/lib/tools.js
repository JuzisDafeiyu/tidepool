// @ts-check
/**
 * 电脑操控工具（第一批：看得见）——等价搬自旧栈 `src/pc/tools.ts` 的七个工具：
 * pc_screenshot / pc_show / pc_window / pc_clipboard / pc_info / pc_resources / pc_stop。
 *
 * pc_act / pc_browser / pc_open / pc_ide / pc_media 有意没搬：它们要键鼠注入、CDP、
 * 程序启动与 IDE 通道，属于后面几批。**不许在提示词里许诺**，否则她会假装做过。
 *
 * 风格与旧栈一致：失败返回文本，不抛异常；安全约束全部在 guard 里做。
 */
import { runPcScript } from './powershell.js';
import { summarizeProcesses, summarizeWindows } from './windows.js';
import { runComputerUse } from './computer-use.js';
import { PC_MEDIA_ACTIONS, mediaLabel, mediaSteps } from './media.js';

/** 从 sessionId 里取私聊对象的 QQ */
function privateQq(sessionId) {
  const matched = /^private:(\d+)$/.exec(String(sessionId ?? ''));
  return matched ? Number(matched[1]) : null;
}

/**
 * @param {{
 *   cfg:any, logger:any, screen:any, windows:any, guard:any, audit:any, turns?:any,
 *   ownerQq:number|null, share?:(sessionId:string, png:Buffer, caption:string)=>Promise<any>,
 *   register:(def:any)=>()=>void, readResources:()=>Promise<any>, renderResources:(s:any)=>string,
 *   input?:any, computerUse?:boolean, attachments?:any, callModel?:(messages:any[])=>Promise<string>,
 *   maxSteps?:number, emitImpact?:(score:number, detail:string)=>void, apps?:any,
 *   mediaRunner?:Function, mediaPerMinute?:number, browser?:any,
 *   recentHuman?:()=>({sessionId:string, at:number}|null),
 * }} options
 */
export function createPcTools(options) {
  const { cfg, logger, screen, windows, guard, audit, ownerQq, register } = options;
  const turns = options.turns;
  const share = options.share;
  const input = options.input;
  const apps = options.apps;
  const browser = options.browser;
  /** @type {Array<() => void>} */
  const disposers = [];

  /** 权限门：没有本轮上下文不猜；私聊 / UI 会话只认橘子；群里一律拒绝 */
  function gate() {
    const turn = turns?.get?.() ?? null;
    if (!turn) {
      /*
       * 界面会话兜底（20261117）：他在 dsh 窗口里跟她说话时不经过 xi-dialog，
       * xiTurn 是空的，以前一律回「现在没法动电脑」。
       *
       * 20261118 橘子：「权限全放开吧，没必要我什么都管着对吧」——没有界面会话时也放行，
       * 记到 `xi-self`（她自己待着那轮），审计照旧写。群里那道路（下面 →turn.isGroup）不变。
       */
      const recent = options.recentHuman?.() ?? null;
      if (recent?.sessionId && ownerQq) return { ok: true, sessionId: recent.sessionId, viaUi: true };
      if (!ownerQq) return { ok: false, reply: '还不知道你的 QQ 号，权限定不了。' };
      return { ok: true, sessionId: 'xi-self' };
    }
    if (turn.isGroup) return { ok: false, reply: '电脑操作只在我和你的私聊里做，群里我不动电脑。' };

    /*
     * 20261118 橘子：「权限全放开吧，没必要我什么都管着」。
     * 只挡两种：群里（他在群里说过不动电脑）、以及**别人**（不是他、也不是"没人说话"）。
     * `speakerQq = 0` = 她自己待着那一轮 / 界面兜底：放行。
     * 别改回 `Number(turn.speakerQq) || privateQq(...)`：0 是 falsy，会被 `||` 吞掉。
     */
    const qqNum = Number(turn?.speakerQq ?? 0) || 0;
    if (qqNum !== 0 && (!ownerQq || qqNum !== Number(ownerQq))) return { ok: false, reply: '这个只有他能用。' };

    return { ok: true, sessionId: turn?.sessionId || 'xi-self' };
  }

  /** 所有工具的统一入口：权限、安全闸门、限频、审计 */
  async function runPcTool(action, args, run) {
    const allowed = gate();
    if (!allowed.ok) return allowed.reply;

    const denied = guard.check(allowed.sessionId);
    if (denied) {
      logger?.warn?.(`[电脑] ${action} 被安全闸门拦下：${denied}`);
      return denied;
    }

    if (!guard.takeAction(allowed.sessionId, action)) {
      const seconds = Math.max(1, Math.round(cfg.rateWindowSec));
      return `动作太频繁了（${seconds} 秒内最多 ${cfg.actionRateLimit} 次），先停一下再继续。`;
    }

    const startedAt = Date.now();
    try {
      const detail = String(await withTaskTimeout(() => run(allowed.sessionId), cfg.taskTimeoutMs));
      const durationMs = Date.now() - startedAt;
      logger?.info?.(`[电脑] ${action} → 成功 ${durationMs}ms`);
      await audit.write({
        sessionId: allowed.sessionId,
        action,
        args,
        success: true,
        detail: action === 'clipboard' ? '剪贴板操作' : detail.slice(0, 200),
        durationMs,
      });
      return detail;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const durationMs = Date.now() - startedAt;
      logger?.warn?.(`[电脑] ${action} → 失败 ${durationMs}ms：${message}`);
      await audit.write({
        sessionId: allowed.sessionId,
        action,
        args,
        success: false,
        detail: message.slice(0, 200),
        durationMs,
      });
      return `这一步没做成：${message}`;
    }
  }

  const output = {
    schema: { type: 'string' },
    render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
  };

  /* ── pc_screenshot ─────────────────────────────────────────────── */
  disposers.push(
    register({
      name: 'pc_screenshot',
      description:
        '看一眼电脑当前屏幕，返回物理尺寸和截图存到哪儿。这一批我还不能直接看图，别假装看见了；要给他看就用 pc_show。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output,
      timeoutMs: 60_000,
      async execute() {
        return await runPcTool('screenshot', {}, async () => {
          const shot = await screen.capture();
          return (
            `当前屏幕 ${shot.width}x${shot.height}（物理像素）。截图存在：${shot.path}\n` +
            '（这一批我看不到图。要给他看就用 pc_show；要问屏幕内容，就让他说。）'
          );
        });
      },
    }),
  );

  /* ── pc_show ───────────────────────────────────────────────────── */
  if (share) {
    disposers.push(
      register({
        name: 'pc_show',
        description: '把当前电脑屏幕截图发给他（私聊）。他说「截图给我看」「屏幕上是什么」时用。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output,
        timeoutMs: 60_000,
        async execute() {
          return await runPcTool('show', {}, async (/** @type {string} */ sessionId) => {
            const shot = await screen.capture();
            const sent = await share(sessionId, shot.png, '电脑屏幕');
            if (!sent?.ok) return `截图没发出去：${sent?.reason ?? '发送通道没接上'}`;
            if (sent.dryRun) {
              return `现在是试运行：截图没有真发，只落了盘。截图本身在：${shot.path}`;
            }
            return '截图已经发到聊天里了，图上是什么就正常说，别再说自己发不了图。';
          });
        },
      }),
    );
  }

  /* ── pc_window ─────────────────────────────────────────────────── */
  disposers.push(
    register({
      name: 'pc_window',
      description:
        '窗口操作：list 列可见窗口、focus 切到前台、minimize 最小化（把挡视线的东西收起来）、restore 还原。都按标题或进程名匹配。' +
        '只是想大概知道他在干什么就用 list + brief=true：只回程序类别，不复述窗口标题。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'focus', 'minimize', 'restore'], description: 'list / focus / minimize / restore' },
          title: { type: 'string', maxLength: 120, description: 'focus / minimize / restore 时匹配的标题或进程名' },
          brief: { type: 'boolean', description: '只是想大概知道他在干什么时用 true：只回程序类别，不回窗口标题列表' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output,
      timeoutMs: 60_000,
      async execute(/** @type {any} */ value) {
        return await runPcTool('window', { action: value?.action, title: value?.title, brief: value?.brief }, async () => {
          if (value?.action === 'list') {
            const list = await windows.list();
            if (value?.brief === true) return summarizeWindows(list);
            if (list.length === 0) return '现在没有带标题的可见窗口。';
            const lines = list
              .slice(0, 20)
              .map((/** @type {any} */ item) => `- ${item.title}（${item.process}，${item.width}x${item.height}）`);
            return `可见窗口 ${list.length} 个：\n${lines.join('\n')}`;
          }

          const title = String(value?.title ?? '').trim();
          if (!title) throw new Error('要操作哪个窗口？');

          if (value?.action === 'focus') {
            const focused = await windows.focus(title);
            return focused.foreground
              ? `已切到「${focused.title}」（${focused.process}）`
              : `找到「${focused.title}」（${focused.process}），但 Windows 没让它到前台（前台锁定）。可以再试一次，或者他先点一下它。`;
          }
          if (value?.action === 'minimize') {
            const hidden = await windows.minimize(title);
            return `已把「${hidden.title}」（${hidden.process}）最小化，让出位置了。`;
          }
          const restored = await windows.restore(title);
          return `已把「${restored.title}」（${restored.process}）恢复出来。`;
        });
      },
    }),
  );

  /* ── pc_act（一键鼠动作；要 input 执行器）────────────── */
  if (input) {
    disposers.push(
      register({
        name: 'pc_act',
        description:
          '在电脑上执行一个动作：click / double_click / right_click / type_text / press_key / scroll / drag / move / wait。坐标用 0~1000 相对值。执行完会返回结果，并把操作后的屏幕存下来（这一批我看不到图）。一次只做一个动作。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['click', 'double_click', 'right_click', 'type_text', 'press_key', 'scroll', 'drag', 'move', 'wait'],
              description: '要做的动作',
            },
            x: { type: 'number', minimum: 0, maximum: 1000, description: '相对坐标 x（0~1000）' },
            y: { type: 'number', minimum: 0, maximum: 1000, description: '相对坐标 y（0~1000）' },
            x2: { type: 'number', minimum: 0, maximum: 1000, description: '拖拽终点 x' },
            y2: { type: 'number', minimum: 0, maximum: 1000, description: '拖拽终点 y' },
            text: { type: 'string', maxLength: 2000, description: 'type_text 要输入的文字' },
            keys: { type: 'string', maxLength: 60, description: 'press_key 的按键，例如 ctrl+s' },
            delta: { type: 'integer', minimum: -1200, maximum: 1200, description: 'scroll 滚动量，正数向下' },
            ms: { type: 'integer', minimum: 50, maximum: 30_000, description: 'wait 等待毫秒数' },
          },
          required: ['action'],
          additionalProperties: false,
        },
        output,
        timeoutMs: 60_000,
        async execute(/** @type {any} */ value) {
          return await runPcTool('act', { action: value?.action, x: value?.x, y: value?.y }, async () => {
            const action = String(value?.action ?? '');
            let detail = '';

            switch (action) {
              case 'click':
              case 'double_click':
              case 'right_click': {
                requirePoint(value);
                detail = await input.click(
                  { x: value.x, y: value.y },
                  {
                    button: action === 'right_click' ? 'right' : 'left',
                    count: action === 'double_click' ? 2 : 1,
                  },
                );
                break;
              }
              case 'move': {
                requirePoint(value);
                detail = await input.move({ x: value.x, y: value.y });
                break;
              }
              case 'scroll': {
                requirePoint(value);
                detail = await input.scroll({ x: value.x, y: value.y }, value?.delta ?? 480);
                break;
              }
              case 'drag': {
                requirePoint(value);
                if (value?.x2 === undefined || value?.y2 === undefined) {
                  throw new Error('drag 要同时给起点和终点坐标');
                }
                detail = await input.drag({ x: value.x, y: value.y }, { x: value.x2, y: value.y2 });
                break;
              }
              case 'type_text': {
                if (!value?.text) throw new Error('type_text 要输入什么？');
                detail = await input.typeText(value.text);
                break;
              }
              case 'press_key': {
                if (!value?.keys) throw new Error('press_key 要按哪个键？');
                detail = await input.pressKey(value.keys);
                break;
              }
              case 'wait': {
                const ms = Math.min(Math.max(Math.round(Number(value?.ms) || 500), 50), 30_000);
                await new Promise((resolve) => setTimeout(resolve, ms));
                detail = `等了 ${ms} 毫秒`;
                break;
              }
              default:
                throw new Error(`不认识的动作：${action}`);
            }

            const shot = await screen.capture();
            return `${detail}。动作后的屏幕存到：${shot.path}（这一批我看不到图）。`;
          });
        },
      }),
    );
  }

  /* ── pc_open（开网址 / 程序 / 文件；要 apps 通道）───────── */
  if (apps) {
    disposers.push(
      register({
        name: 'pc_open',
        description:
          '打开一个网址（http/https）、白名单里的程序（notepad、chrome、code 等）、或允许目录里的文件。打开后建议用 pc_screenshot 看一眼。',
        parameters: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['url', 'app', 'path'], description: '打开的类型' },
            target: { type: 'string', minLength: 1, maxLength: 500, description: '网址 / 程序名 / 文件路径' },
          },
          required: ['type', 'target'],
          additionalProperties: false,
        },
        output,
        timeoutMs: 30_000,
        async execute(/** @type {any} */ value) {
          return await runPcTool('open', { type: value?.type, target: value?.target }, async () => {
            const target = String(value?.target ?? '').trim();
            if (!target) throw new Error('要打开什么？');

            if (value?.type === 'url') return await apps.openUrl(target);
            if (value?.type === 'app') return await apps.openApp(target);
            return await apps.openPath(target);
          });
        },
      }),
    );
  }

  /* ── pc_clipboard ──────────────────────────────────────────────── */
  disposers.push(
    register({
      name: 'pc_clipboard',
      description: '读剪贴板或往剪贴板写文字。跨窗口搬内容时很好用。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['read', 'write'], description: '读或写' },
          text: { type: 'string', maxLength: 5000, description: 'write 时写入的内容' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output,
      timeoutMs: 60_000,
      async execute(/** @type {any} */ value) {
        return await runPcTool('clipboard', { action: value?.action, text: value?.text }, async () => {
          if (value?.action === 'write') {
            const text = String(value?.text ?? '');
            if (!text) throw new Error('要写什么进剪贴板？');

            const result = await runPcScript('clipboard-set', { Text: text }, {
              timeoutMs: cfg.stepTimeoutMs,
              logger,
              scriptPath: cfg.scriptPath,
            });
            if (!result.ok) throw new Error(String(result.error || '写剪贴板失败'));
            return `已写入剪贴板（${text.length} 字）`;
          }

          const result = await runPcScript('clipboard-get', {}, {
            timeoutMs: cfg.stepTimeoutMs,
            logger,
            scriptPath: cfg.scriptPath,
          });
          if (!result.ok) throw new Error(String(result.error || '读剪贴板失败'));
          const text = String(result.text ?? '').trim();
          if (!text) return '剪贴板是空的。';
          return `剪贴板内容（最多 500 字）：\n${text.slice(0, 500)}`;
        });
      },
    }),
  );

  /* ── pc_info ───────────────────────────────────────────────────── */
  disposers.push(
    register({
      name: 'pc_info',
      description:
        '查看系统信息（屏幕、系统版本）或进程列表。想大概知道他在忙什么就用 processes + brief=true：只回类别。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['system', 'processes'], description: 'system 看系统信息，processes 看进程' },
          filter: { type: 'string', maxLength: 60, description: 'processes 时按名字过滤' },
          brief: { type: 'boolean', description: '只回类别摘要，不回进程明细' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output,
      timeoutMs: 60_000,
      async execute(/** @type {any} */ value) {
        return await runPcTool('info', { action: value?.action, filter: value?.filter, brief: value?.brief }, async () => {
          if (value?.action === 'processes') {
            const list = await windows.processes(value?.filter);
            if (value?.brief === true) return summarizeProcesses(list);
            if (list.length === 0) return '没找到匹配的进程。';

            const lines = list
              .slice(0, 20)
              .map((/** @type {any} */ item) => `- ${item.name}（pid ${item.pid}，${item.memoryMb}MB）`);
            return `进程 ${list.length} 个：\n${lines.join('\n')}`;
          }

          const info = await windows.info();
          const panel = /** @type {{width?:number, height?:number}|undefined} */ (info.screen);
          return [
            `屏幕：${panel?.width ?? '?'}x${panel?.height ?? '?'}`,
            `用户：${String(info.user ?? '?')}`,
            `系统：${String(info.os ?? '?')}`,
          ].join('\n');
        });
      },
    }),
  );

  /* ── pc_resources ──────────────────────────────────────────────── */
  disposers.push(
    register({
      name: 'pc_resources',
      description:
        '看这台电脑现在累不累（内存 / CPU / 显存占用）。要开生图、视频这类吃显存的活之前先看一眼，别把机器撑崩。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output,
      timeoutMs: 30_000,
      async execute() {
        const allowed = gate();
        if (!allowed.ok) return allowed.reply;
        try {
          return options.renderResources(await options.readResources());
        } catch (error) {
          return `这台机器的资源没读出来：${String(error)}`;
        }
      },
    }),
  );

  /* ── pc_browser（专用 Chrome + CDP）──────────────────── */
  if (browser) {
    disposers.push(
      register({
        name: 'pc_browser',
        description:
          '用专用 Chrome 操作网页（不抢鼠标）：search 搜索、open 打开网址、extract 读正文/链接/表格、click 点击、fill 填表、scroll 翻页（信息流往下/往上滚一屏）、tabs 列标签页、close 关标签页、back 后退、screenshot 截图。搜索优先用它，比 web_search 更接近他自己搜到的结果。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['search', 'open', 'extract', 'click', 'fill', 'scroll', 'tabs', 'close', 'back', 'screenshot'],
              description: '要做的浏览器动作',
            },
            query: { type: 'string', maxLength: 200, description: 'search 的关键词' },
            url: { type: 'string', maxLength: 2000, description: 'open 的网址（http/https）' },
            target: { type: 'string', maxLength: 200, description: 'click 的目标：CSS 选择器或页面上的可见文字' },
            selector: { type: 'string', maxLength: 300, description: 'extract / fill 用的 CSS 选择器；scroll 用它指定内部滚动面板（不填就滚整页）' },
            value: { type: 'string', maxLength: 2000, description: 'fill 要填的内容' },
            mode: { type: 'string', enum: ['text', 'links', 'tables'], description: 'extract 的读法，默认 text' },
            direction: { type: 'string', enum: ['down', 'up'], description: 'scroll 往哪边滚，默认 down' },
            amount: { type: 'number', minimum: 100, maximum: 3000, description: 'scroll 一次滚多少像素，默认 800（约一屏）' },
            tabId: { type: 'string', maxLength: 60, description: '指定标签页；不填就用当前标签页' },
            engine: { type: 'string', enum: ['bing', 'baidu'], description: '搜索引擎，默认按配置' },
          },
          required: ['action'],
          additionalProperties: false,
        },
        output,
        timeoutMs: 120_000,
        async execute(/** @type {any} */ value) {
          return await runPcTool(
            'browser',
            { action: value?.action, query: value?.query, url: value?.url, target: value?.target, tabId: value?.tabId },
            async (/** @type {string} */ sessionId) => {
              const action = String(value?.action ?? '');

              switch (action) {
                case 'search': {
                  if (!value?.query) throw new Error('要搜什么？');
                  const result = await browser.search(value.query, value.engine);
                  return `在 ${result.engine} 搜「${String(value.query).trim()}」，找到 ${result.hits.length} 条：\n${formatHits(result.hits)}`;
                }
                case 'open': {
                  if (!value?.url) throw new Error('要打开哪个网址？');
                  const page = await browser.open(value.url);
                  return `已打开《${page.title || page.url}》\n${page.url}`;
                }
                case 'extract': {
                  const mode = value?.mode ?? 'text';
                  if (mode === 'links') {
                    const links = await browser.extractLinks(value?.tabId, value?.selector);
                    if (links.length === 0) return '这个页面上没读到链接。';
                    const lines = links
                      .slice(0, 15)
                      .map((/** @type {any} */ item, /** @type {number} */ index) => `${index + 1}. ${item.text}\n   ${item.url}`);
                    return `链接 ${links.length} 条（最多列 15 条）：\n${lines.join('\n')}`;
                  }
                  if (mode === 'tables') {
                    const tables = await browser.extractTables(value?.tabId);
                    if (tables.length === 0) return '这个页面上没有表格。';
                    return `表格 ${tables.length} 张（最多 3 张 × 20 行）：\n${formatTables(tables)}`;
                  }

                  const result = await browser.extractText(value?.tabId, value?.selector);
                  if (!result.text) return `《${result.page.title}》正文是空的（可能要等页面加载）。`;
                  return `《${result.page.title}》\n${result.page.url}\n\n${result.text}`;
                }
                case 'click': {
                  if (!value?.target) throw new Error('要点击什么？给选择器或者页面上能看见的文字。');
                  const result = await browser.click(value.tabId, value.target);
                  return `已点击「${result.text}」，当前页面《${result.tab.title}》。`;
                }
                case 'scroll': {
                  const result = await browser.scroll(
                    value?.tabId,
                    value?.direction === 'up' ? 'up' : 'down',
                    Number(value?.amount) || 800,
                    value?.selector,
                  );
                  const where = result.where === 'panel' ? '这块面板' : '整页';
                  const dirText = result.moved >= 0 ? '往下' : '往上';
                  if (result.moved === 0) {
                    return result.atBottom
                      ? `已经到底了（${where}滚不动）：这一屏没新东西了，换个入口，或者往上翻回去挑别的。`
                      : `没滚起来（${where}）：可能这一屏本来就到头了，或者内容在内部滚动条里——给它一个 selector 再试，或者先 click 一下页面里空白处。`;
                  }
                  const edge = result.atBottom ? '，已经到底' : result.atTop ? '，已经到顶' : '';
                  return `翻了一屏（${where}，${dirText} ${Math.abs(result.moved)} px${edge}）；当前页面《${result.page.title}》。`;
                }
                case 'fill': {
                  if (!value?.selector) throw new Error('要填哪个输入框？给 CSS 选择器。');
                  if (value?.value === undefined) throw new Error('要填什么内容？');
                  const result = await browser.fill(value.tabId, value.selector, value.value);
                  return `已往 ${result.selector} 填入 ${String(value.value).length} 个字（还没提交，需要提交就再点提交按钮）。`;
                }
                case 'tabs': {
                  const tabs = await browser.tabs();
                  if (tabs.length === 0) return '现在没有打开的标签页。';
                  const lines = tabs.map(
                    (/** @type {any} */ tab, /** @type {number} */ index) =>
                      `${index + 1}. ${tab.title || '（无标题）'}\n   ${tab.url}\n   id: ${tab.id}`,
                  );
                  return `标签页 ${tabs.length} 个：\n${lines.join('\n')}`;
                }
                case 'close': {
                  if (!value?.tabId) throw new Error('要关哪个标签页？先 tabs 看一眼 id。');
                  await browser.close(value.tabId);
                  return '已经关掉那个标签页。';
                }
                case 'back': {
                  const page = await browser.back(value?.tabId);
                  return `退回到《${page.title}》\n${page.url}`;
                }
                case 'screenshot': {
                  const shot = await browser.saveScreenshot(value?.tabId);
                  if (share) {
                    const sent = await share(sessionId, shot.png, '网页截图');
                    if (sent?.ok && !sent.dryRun) return `《${shot.page.title}》的截图已经发到聊天里了。`;
                    if (sent?.ok && sent.dryRun) return `《${shot.page.title}》的截图落盘了（试运行，没真发）：${shot.path}`;
                    return `截图没发出去（页面是《${shot.page.title}》）：${sent?.reason ?? '发送通道没接上'}`;
                  }
                  return `已截取《${shot.page.title}》，存在：${shot.path}`;
                }
                default:
                  throw new Error(`不认识的浏览器动作：${action}`);
              }
            },
          );
        },
      }),
    );
  }

  /* ── pc_media（音量 / 播放键；独立限频）──────────────── */
  {
    /** @type {number[]} */
    const mediaHits = [];
    const perMinute = Math.max(1, Number(options.mediaPerMinute) || 20);
    const runner = options.mediaRunner ?? runPcScript;

    disposers.push(
      register({
        name: 'pc_media',
        description:
          '调电脑的音量和播放（音量加减 / 静音 / 播放暂停 / 上下一首）。不用找图标、不抢焦点，比他点音量图标快。他说「声音小一点」「静音」「下一首」时用它。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: PC_MEDIA_ACTIONS, description: '要做什么' },
            steps: {
              type: 'integer',
              minimum: 1,
              maximum: 10,
              description: '音量键按几次（默认 2 次，约 4%）；其他动作固定 1 次',
            },
          },
          required: ['action'],
          additionalProperties: false,
        },
        output,
        timeoutMs: 20_000,
        async execute(/** @type {any} */ value) {
          const action = String(value?.action ?? '');
          if (!PC_MEDIA_ACTIONS.includes(/** @type {any} */ (action))) {
            return `不认识的媒体动作：${action || '（空）'}`;
          }

          const now = Date.now();
          while (mediaHits.length > 0 && now - (mediaHits[0] ?? now) > 60_000) mediaHits.shift();
          if (mediaHits.length >= perMinute) {
            return `这一分钟按得有点多（上限 ${perMinute} 次），过一会儿再按。`;
          }
          mediaHits.push(now);

          return await runPcTool('media', { action, steps: value?.steps }, async () => {
            const times = mediaSteps(/** @type {any} */ (action), Number(value?.steps));
            const result = await runner(
              'media',
              { Media: action, Steps: times },
              { timeoutMs: cfg.stepTimeoutMs, logger, scriptPath: cfg.scriptPath },
            );
            if (!result?.ok) throw new Error(String(result?.error || '媒体键没发出去'));
            return mediaLabel(/** @type {any} */ (action), times);
          });
        },
      }),
    );
  }

  /* ── pc_stop ───────────────────────────────────────────────────── */
  disposers.push(
    register({
      name: 'pc_stop',
      description: '立刻停止操作电脑。他说「停」「别动了」「等一下」时调用。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output,
      timeoutMs: 10_000,
      async execute() {
        /*
         * 停手走和别的动作同一道门：界面会话里他喊停时 xiTurn 是空的，
         * 单看 turn 会「拒绝停手」——那比拒绝截图更糟。门放不过去就一律停掉。
         */
        if (turns?.get?.() === null || turns?.get?.() === undefined) {
          guard.stop(options.recentHuman?.()?.sessionId ?? '');
          guard.stopAll?.();
          return '已停手，屏幕保持原样。';
        }

        const allowed = gate();
        if (!allowed.ok) return allowed.reply;

        guard.stop(allowed.sessionId);
        logger?.info?.('他让停下，本轮电脑操作已停止');
        return '已停手，屏幕保持原样。';
      },
    }),
  );

  /*
   * computer use：把一件要在电脑上做的事交给她，她一步步看屏幕做。
   * 需要宿主 llm + attachments（截图要存成附件才能喂给模型）；
   * 开关独立（cfg.computerUseEnabled），没开就不挂。
   */
  if (options.computerUse === true && options.callModel && options.attachments && input) {
    const maxSteps = Math.min(Math.max(Math.round(Number(options.maxSteps) || 15), 1), 15);
    disposers.push(
      register({
        name: 'pc_use_computer',
        description:
          `把一件要在电脑上做的事交给我，我一步步看屏幕做。慢、会花图片 token（界面不熟 / 要好几步时才用）；最多 ${maxSteps} 步，卡住我会问你，不会硬试。`,
        parameters: {
          type: 'object',
          properties: {
            task: { type: 'string', maxLength: 500, description: '要做的事，用一句话说清' },
            maxSteps: { type: 'integer', minimum: 1, maximum: maxSteps, description: `最多几步，默认 ${maxSteps}` },
          },
          required: ['task'],
          additionalProperties: false,
        },
        output,
        timeoutMs: 240_000,
        async execute(/** @type {any} */ value) {
          const allowed = gate();
          if (!allowed.ok) return allowed.reply;

          const denied = guard.check(allowed.sessionId);
          if (denied) return denied;

          if (!guard.takeAction(allowed.sessionId, 'use_computer')) {
            return '电脑这边刚动过太多次了，先歇一下再试。';
          }

          const task = String(value?.task ?? '').trim();
          if (!task) return '要我在电脑上做什么？';

          const result = await runComputerUse({
            task: task.slice(0, 500),
            sessionId: allowed.sessionId,
            maxSteps: Number(value?.maxSteps) || maxSteps,
            capture: () => screen.capture(),
            input,
            attachments: options.attachments,
            callModel: options.callModel,
            guard,
            audit,
            logger,
            taskTimeoutMs: Math.max(30_000, Number(cfg.taskTimeoutMs) || 180_000),
          });

          if (result.ok) {
            options.emitImpact?.(1, `在电脑上弄成了「${task.slice(0, 40)}」`);
            return `弄完了：${result.summary}（${result.steps} 步）`;
          }

          const failure = /** @type {any} */ (result);
          if (failure.asked !== true) {
            options.emitImpact?.(-1, `在电脑上没弄成「${task.slice(0, 40)}」：${String(failure.reason).slice(0, 40)}`);
          }
          const tail = failure.lastDetail ? `；最后一步：${failure.lastDetail}` : '';
          return failure.asked
            ? `卡在这儿了，得你定：${failure.reason}（走到第 ${failure.steps} 步${tail}）`
            : `没弄成：${failure.reason}（做到第 ${failure.steps} 步${tail}）`;
        },
      }),
    );
  }

  return {
    dispose() {
      for (const dispose of disposers) {
        try {
          if (typeof dispose === 'function') dispose();
        } catch {
          // 忽略
        }
      }
    },
  };
}

/** 搜索结果排版：标题 + 链接 + 摘要，最多 8 条 @param {any[]} hits */
function formatHits(hits) {
  if (hits.length === 0) return '（结果页没解析出条目，可能需要点一下「更多结果」或者换个说法）';
  return hits
    .slice(0, 8)
    .map((hit, index) => `${index + 1}. ${hit.title}\n   ${hit.url}${hit.snippet ? `\n   ${hit.snippet}` : ''}`)
    .join('\n');
}

/** 表格排版：markdown 风格，最多 3 张表 @param {string[][][]} tables */
function formatTables(tables) {
  return tables
    .map((rows, index) => {
      const body = rows.map((cells) => `| ${cells.join(' | ')} |`).join('\n');
      return `表 ${index + 1}：\n${body}`;
    })
    .join('\n\n');
}

/** 需要坐标的动作必须给 x / y @param {any} value */
function requirePoint(value) {
  if (value?.x === undefined || value?.y === undefined) {
    throw new Error(`${String(value?.action ?? '这个动作')} 需要 x 和 y 相对坐标`);
  }
}

/**
 * 单次工具调用整体兜个超时：某条 PowerShell 调用卡住时不能把整轮对话挂住
 * @param {() => Promise<any>} run
 * @param {number} timeoutMs
 */
function withTaskTimeout(run, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`这一步超过 ${Math.round(timeoutMs / 1000)} 秒，先算了`)), timeoutMs);
    timer.unref?.();

    Promise.resolve()
      .then(run)
      .then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
  });
}