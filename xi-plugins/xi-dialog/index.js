// @ts-check
/**
 * xi-dialog —— 对话核心（第一版，最小闭环）。
 *
 * 一条 QQ 消息的路径：
 *   xi/message（xi-onebot 已去重）
 *     → 取纯文本 → xiMemory.refreshForTopic(text)（按话题「想起」）
 *     → 建 agent（挂 xi preset，人格 + 记忆工具都从 preset 来）
 *     → followup → whenIdle 收 assistant 文本
 *     → xiOnebot.sendPrivateMsg / sendGroupMsg（dryRun 下不真发，落 data/xi-dryrun）
 *
 * 第一版刻意从简，几处先记着、下一步再补：
 *   - 同一段对话复用 agent（会话池，闲置 20 分钟释放），重启后靠记忆兜；
 *   - 回复先整段发，不做 1500 字切段；
 *   - 私聊固定 sessionId（xi-main）与「QQ/UI 共用会话」留到下一版；
 *   - 没做权限门（私聊只认橘子 / 群白名单）——那是后续批次，现在 dryRun 反正不真发。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const HERE = path.dirname(fileURLToPath(import.meta.url));

import z from '@deepseek-ai/schemastery';
import { createGroupDecider, createGroupRateGate, worthJudging } from './lib/group-decider.js';
import { createConversationPool, createWithSessionFallback, releaseAfterTurn } from './lib/conversations.js';
import { createTurnContext } from './lib/turn.js';
import { createDialogTrace } from './lib/trace.js';
import { emergencyCompact, DEFAULT_COMPACT_AT } from './lib/compact-fallback.js';
import { admitInboundImages } from './lib/inbound-images.js';
import { admitInboundFiles, describeInboundFiles } from './lib/inbound-files.js';
import { createPrivateWake } from './lib/wake.js';

export const name = 'xi-dialog';

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  /*
   * 20261117 橘子定：**以后只单聊，群聊整块禁用**（「群聊相关的不用管了，直接禁用吧」）。
   * 默认关——`.env` 不写就是关；哪天真要收群，写 `GROUP_ENABLED=true` 再重启即可（代码一块没拆，只是不接）。
   * 关掉之后：群消息在入口就返回，不落库、不建群会话、不注入群语气，也不占写句柄（省得界面开着把 QQ 挡了）。
   */
  groupEnabled: z
    .boolean()
    .default(process.env.GROUP_ENABLED === 'true')
    .description('群聊总开关（默认关，橘子 20261117 定：以后只单聊）'),
  chunkSize: z.number().default(1500).description('回复超过多少字切段（旧栈 1500）'),
  botName: z.string().default('大肥鱼').description('群里叫这个名字也算叫她（要和人格里的外号一致）'),
  groupReply: z
    .union(['at', 'all'])
    .default('at')
    .description('群聊怎么回：at = 只有 @ 她 / 叫她名字才回（旧栈硬规则）；all = 每条都回（调试用）'),
  groupAutoChat: z
    .boolean()
    .default(false)
    .description('群里没被叫时，也让判断器决定要不要接一句（旧栈 GROUP_AUTO_CHAT 默认关；开了会多花少量判断调用）'),
  groupContextSize: z.number().default(6).description('判断时带最近几条群消息'),
  groupMinIntervalSec: z.number().default(45).description('两次自主接话的最小间隔（秒）'),
  groupMaxPerHour: z.number().default(12).description('每小时自主接话上限'),
  groupJudgeWindowSec: z.number().default(60).description('判断窗口：这段时间内不重复判断（多条消息拼到下一次）'),
  groupJudgeMaxPerHour: z.number().default(30).description('每小时判断次数上限（和说话上限分开算）'),
  sessionIdleMinutes: z
    .number()
    .default(720)
    .description('同一段对话闲置多少分钟才释放（默认 12 小时：跨一个工作日；期间复用同一个 agent，她才记得刚才聊了什么）'),
  maxConversations: z.number().default(20).description('同时最多保留几段对话（超了先放最久没动的）'),
  privateSessionId: z
    .string()
    .default(process.env.XI_PRIVATE_SESSION_ID || 'xi-main')
    .description('私聊用的磁盘会话 id（默认 xi-main：与 dsh UI 里那条「汐」是同一条，点开能接着聊）'),
  resumeSession: z
    .boolean()
    .default(true)
    .description('磁盘上有这条会话就续接（关掉则每次新建，她不记得刚聊过什么）'),
  emergencyCompact: z
    .boolean()
    .default(false)
    .description('Y3 兜底：滚不动又快到上下文上限时，让宿主临时压一次（会遮掉一部分原话，切主前再开）'),
  emergencyCompactAt: z.number().default(DEFAULT_COMPACT_AT).description('到上下文多少比例才触发兜底压缩（默认 0.8）'),
  seeImages: z.boolean().default(true).description('QQ 发来的图能看见（下载后交给宿主附件服务；关了就当没图）'),
  shareWithUi: z
    .boolean()
    .default(true)
    .description('私聊主会话每轮说完就放开写句柄（QQ 与 dsh 界面共用 xi-main；关了界面打不开、但每句少一次重建）'),
  imageMaxCount: z.number().default(4).description('一条消息最多带几张图（多了只带前几张）'),
  imageMaxBytes: z.number().default(10 * 1024 * 1024).description('单张图大小上限（字节；协议端链接过期/超大都会被跳过）'),
  imageTimeoutMs: z.number().default(8000).description('单张图下载超时（毫秒）'),
});

/**
 * 磁盘会话 id（C4）：**他只占一条**，群聊各自独立，陌生人私聊各回各家。
 *
 * - 橘子私聊：默认 `xi-main`——就是 dsh UI 历史列表里那条「汐」，点开能接着聊，两边原话互通；
 * - 群聊：`xi-group-<群号>`，只在本群内，绝不与私聊 / 其它群共通（AGENCY 隐私边界）；
 * - **其他 QQ 私聊**：`private:<qq>`。不能也塞进 `xi-main`——那等于让陌生人
 *   直接接着橘子和她的私聊往下说，历史串台（20261102 自查 C4 时发现，旧栈本来就是按人分会话）。
 *
 * @param {'private'|'group'|string} messageType
 * @param {any} payload
 * @param {string} [configured] 配置里的私聊会话 id
 * @param {number} [ownerQq] 橘子 QQ（0/未配 = 认不出谁是他，那就都按陌生人分会话）
 * @returns {string}
 */
export function sessionSeedFor(messageType, payload, configured, ownerQq) {
  if (messageType === 'group') return `xi-group-${payload?.group_id ?? 'unknown'}`;

  const owner = Number(ownerQq ?? 0) || 0;
  const sender = Number(payload?.user_id ?? 0) || 0;
  const fixed = String(configured ?? '').trim() || 'xi-main';

  // 认不出 owner（没配）时宁可保守：不把任何人的私聊并进主会话
  if (owner > 0 && sender === owner) return fixed;
  return `private:${sender || 'unknown'}`;
}

/**
 * 这条群消息该不该接（纯函数，单测直接调）。
 *
 * 旧栈硬规则：群里没被 at、也没叫名字时交给判断器，不是每条都回。
 * 新栈还没有那个判断器，所以先用「被叫才回」这条底线——宁可少说一句，也不抢话。
 *
 * @param {any} input
 * @returns {boolean}
 */
/** `/phone` 指令帮助（旧栈 `src/plugins/phone.ts` 同款文案） */
const PHONE_USAGE = [
  '用法：/phone <要做什么>',
  '例如：/phone 打开微信，给文件传输助手发一句 晚上好',
  '我会一步一步来，过程中随时可以接着跟我说话。',
  '另外：/phone status 查看模拟器状态，/phone stop 让我立刻停手',
  '提示：中文输入需要设备装 ADBKeyboard，否则只能输入英文和数字。',
].join('\n');

/**
 * 解析 `/phone` 指令（旧栈 `src/plugins/phone.ts` 等价搬迁）。
 * `/phone` 与 `/手机` 都认；没命中返回 null。
 * @param {string} text
 * @returns {{task:string} | null}
 */
export function parsePhoneCommand(text) {
  const matched = /^[/／](?:phone|手机)(?:\s+([\s\S]*))?$/i.exec(String(text ?? '').trim());
  if (!matched) return null;
  return { task: (matched[1] ?? '').trim() };
}

export function shouldReply(input) {
  if (input.messageType !== 'group') return true;
  if (input.mode === 'all') return true;

  const selfId = input.selfId == null ? '' : String(input.selfId);
  const atMe = Array.isArray(input.segments)
    ? input.segments.some((segment) => {
        const item = /** @type {any} */ (segment);
        return item?.type === 'at' && selfId !== '' && String(item?.data?.qq ?? '') === selfId;
      })
    : false;
  if (atMe) return true;

  const name = String(input.botName ?? '').trim();
  return name.length > 0 && String(input.text ?? '').includes(name);
}

export const inject = ['xiCore', 'xiOnebot', 'xiMemory', 'agents', 'agentPresets', 'agentDefaultModel'];

/** 从 OneBot 消息段里抽纯文本（忽略 at / image 等） */
function extractPlainText(message) {
  if (!Array.isArray(message)) return '';
  return message
    .filter((segment) => segment?.type === 'text' && segment?.data?.text)
    .map((segment) => segment.data.text)
    .join('');
}

/**
 * 表情标记兜底剥离（xiStickers 没装配时也要剥）
 *
 * 为什么兜底：`[表情:xxx]` 是给她看的选择指令，不是给人看的字。
 * 挑不到图时正文照发，但标记原文绝不能漏到他眼前。
 * 规则与 `xi-stickers/lib/mark.js` 保持一致（那边是主实现）。
 */
function stripStickerFallback(text) {
  return String(text ?? '')
    .replace(/[\[【]\s*表情\s*[:：]\s*([^\]】\n]{1,24}?)\s*[\]】]/g, '')
    .replace(/[\[【]\s*表情\s*[:：][^\]】\n]*$/, '');
}

/**
 * 切段：**一行一条**，像真人在 QQ 上一句句敲（20261107 橘子亲自提的：
 * 「让这个消息一行一条的发出来可以吗？这样不好看」——旧栈按 200 字一刀切，
 * 一大段挤在一个气泡里。这里改成按行发。
 *
 * 两条兜底：
 *   - 某一行太长（她一口气写了一大段）：还是按 size 硬切，一条不塞爆；
 *   - 行数太多（超过 MAX_PARTS）：相邻行合并成几条，不然连着刷十几下屏幕。
 * 按字符切时避开代理对，别把 emoji 劈成乱码。
 */
function splitChunks(text, size = 1500) {
  const MAX_PARTS = 12;
  /** @type {string[]} */
  const lines = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.length <= size) {
      lines.push(line);
      continue;
    }
    let rest = line;
    while (rest.length > 0) {
      let cut = size;
      if (cut < rest.length) {
        const code = rest.charCodeAt(cut);
        if (code >= 0xd800 && code <= 0xdbff) cut -= 1; // 落在高位代理上，回退一个
      }
      lines.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
  }
  if (lines.length === 0) return [''];

  if (lines.length <= MAX_PARTS) return lines;

  // 行太多：均分成 MAX_PARTS 条，每条约等长
  const perPart = Math.ceil(lines.length / MAX_PARTS);
  const out = [];
  for (let i = 0; i < lines.length; i += perPart) out.push(lines.slice(i, i + perPart).join('\n'));
  return out;
}

export function apply(ctx, config) {
  const core = ctx.xiCore;
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-dialog] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-dialog] ${t}`),
    error: (t) => ctx.logger?.error?.(`[xi-dialog] ${t}`),
  };

  /** 切段大小（默认 1500，可配） */
  const chunkSize = Math.max(200, Number(config?.chunkSize ?? 1500));

  /** 失败上报（xi-observe 没装就静默）：留痕 + 让她决定要不要主动说一句 */
  const reportFailure = (event, message, error) => {
    try {
      ctx.get?.('xiObserve', false)?.reportError?.({
        level: 'error',
        component: 'agent',
        event,
        message,
        error,
      });
    } catch {
      /* 上报失败不影响主流程 */
    }
  };

  /*
   * 群聊：最近几条消息的缓冲 + 「要不要接一句」的判断器 + 两道限流。
   * 默认关闭（groupAutoChat=false），开了才花判断调用。
   */
  const botName = String(config?.botName ?? '大肥鱼');
  const autoChat = config?.groupAutoChat === true;
  const groupContextSize = Math.max(1, Math.min(30, Number(config?.groupContextSize ?? 6)));
  const groupBuffers = new Map();
  const groupGates = new Map();
  /** 这个群她最后说的一句话（用来判断「说完没人接」） */
  const groupOwnLine = new Map();
  /** 群里上次出声的时间：语音有冷却，不能一条接一条念（旧栈 lastGroupVoiceAt 同款） */
  const lastGroupVoiceAt = new Map();

  const groupGateOf = (groupId) => {
    let gate = groupGates.get(groupId);
    if (!gate) {
      gate = createGroupRateGate({
        minIntervalMs: Math.max(0, Number(config?.groupMinIntervalSec ?? 45)) * 1000,
        maxPerHour: Math.max(1, Number(config?.groupMaxPerHour ?? 12)),
        judgeWindowMs: Math.max(0, Number(config?.groupJudgeWindowSec ?? 60)) * 1000,
        judgeMaxPerHour: Math.max(0, Number(config?.groupJudgeMaxPerHour ?? 30)),
      });
      groupGates.set(groupId, gate);
    }
    return gate;
  };

  const pushGroupLine = (groupId, name, text) => {
    const lines = groupBuffers.get(groupId) ?? [];
    lines.push({ name, text });
    if (lines.length > groupContextSize) lines.splice(0, lines.length - groupContextSize);
    groupBuffers.set(groupId, lines);
  };

  /** 把缓冲渲染成判断器的上下文（不含最新这条） */
  const renderGroupContext = (groupId) =>
    (groupBuffers.get(groupId) ?? []).map((line) => `${line.name}：${line.text}`).join('\n');

  const speakerNameOf = (payload) =>
    String(payload?.sender?.card || payload?.sender?.nickname || payload?.user_id || '群友');

  /** 调模型（只收 text-delta；与 xi-persona 的 group-tone 同款） */
  const callModel = async (messages) => {
    const llm = ctx.get?.('llm', false);
    if (!llm?.stream) throw new Error('没有 llm 服务');
    const selection = ctx.get?.('agentDefaultModel', false)?.currentSelection?.() ?? {};
    const provider = selection.provider || 'deepseek-account';
    const model = selection.model || 'deepseek-flash';
    let out = '';
    for await (const chunk of llm.stream({ provider, model, messages })) {
      if (chunk?.type === 'text-delta' && chunk?.text) out += chunk.text;
    }
    return out;
  };
  const groupDecider = createGroupDecider({ callModel, botName, logger: log });

  /**
   * 没被叫时，问她要不要接一句。要接返回 true（走正常回复），不接返回 false。
   * 判断与说话是两道闸：先能判断，再能说话。
   */
  const maybeAutoSpeak = async (payload, text, name, priorContext) => {
    if (!autoChat || !worthJudging(text)) return false;
    const groupId = Number(payload.group_id);
    const gate = groupGateOf(groupId);
    const now = Date.now();
    if (!gate.canJudge(now)) return false;

    gate.markJudged(now);
    gate.setBusy(true);
    const isOwner = Number(payload.user_id) === Number(core?.ownerQq ?? 0);
    const latestName = isOwner ? `${name}（他本人）` : name;
    const speak = await groupDecider.shouldSpeak(priorContext, { name: latestName, text });
    if (!speak) {
      gate.setBusy(false);
      return false;
    }
    if (!gate.canSpeak(Date.now())) {
      gate.setBusy(false);
      return false;
    }
    gate.markSpoke(Date.now());
    log.info(`群 ${groupId} 自主接话：${name}：${text.slice(0, 40)}`);
    return true;
  };

  /** 没接的群消息也要落库：以后她被叫时才知道前面聊了什么 */
  const persistGroupLine = (payload, text) => {
    try {
      const written = ctx.xiMemory?.appendMessage?.({
        sessionId: `group:${payload.group_id}`,
        role: 'user',
        content: text,
        clientId: `qq:${payload.message_id ?? text}`,
      });
      if (written && typeof written.catch === 'function') written.catch(() => undefined);
    } catch {
      /* 落库失败不影响继续听 */
    }
  };

  /**
 * 磁盘会话 id（C4）：私聊固定一条，群聊各自独立。
 *
 * - 私聊：默认 `xi-main`——就是 dsh UI 历史列表里那条「汐」，点开能接着聊，两边原话互通；
 * - 群聊：`xi-group-<群号>`，只在本群内，绝不与私聊/其它群共通（AGENCY 隐私边界）。
 */
  const sessionSeedOf = (messageType, payload) =>
    sessionSeedFor(messageType, payload, config?.privateSessionId, Number(core?.ownerQq ?? 0));

  /** preset 挂进 agent 作用域（create 与 resume 都要跑一遍，否则醒来没手没嘴） */
  const agentSetup = (resolved) => async (agentCtx) => {
    await ctx.agentPresets.mount(agentCtx, resolved?.id ?? 'xi');
  };

  /**
   * 开一个 agent：磁盘上有这条会话就**续接**，没有才新建（C4）。
   *
   * `resume` 走宿主 `sessionPersistence.open(id,'write')`：句柄一关（`dispose`）只是放掉写句柄，
   * 磁盘会话还在，所以下次还接得上；`create` 同名会撞 `already exists`，
   * 由 `createWithSessionFallback` 加时间戳兜（上次进程没干净退出时才会走到）。
   *
   * `agent-loop` 的 factory 注册得比插件晚，`no agent factory` 要重试等待。
   */
  /**
   * 20261125（橘子：这条会话「取消归档就能收到」了）：
   * 宿主的 `archived-session-gate` 规定**归档的会话（及其后代）在恢复之前不许跑模型步**，
   * 投进去的 followup 会让那一轮被 reject 成 `blocked`——表现就是 turn/start 紧接 turn/end、
   * 一个字都不吐（和 19:35 日志一模一样）。
   *
   * 所以每轮投递前先看一眼这条会话在不在归档集合里，在就先 unarchive（幂等，不在也不报错）。
   * 不这么做，只要有人（包括他自己清理侧栏）把 `xi-qq` 归了档，QQ 就直接哑掉。
   */
  const ensureSessionActive = async (sid) => {
    if (!sid) return;
    try {
      const registry = ctx.get?.('workspaceRegistry', false) ?? null;
      const archived = Array.isArray(registry?.archivedSessionIds)
        ? registry.archivedSessionIds.map((id) => String(id))
        : [];
      if (!archived.includes(String(sid))) return;
      if (typeof registry?.unarchiveSession !== 'function') {
        log.warn(`「${sid}」是归档状态，但拿不到 unarchiveSession（这轮可能被拦成空轮）`);
        return;
      }
      await registry.unarchiveSession(String(sid));
      log.info(`「${sid}」之前被归档了，已取消归档（不然这一轮会被 archived-session-gate 拦成空轮）`);
    } catch (error) {
      log.warn(`检查归档状态失败（这轮照常投）：${String(error)}`);
    }
  };

  const openAgent = async (resolved, seed) => {
    const selection = ctx.agentDefaultModel.currentSelection?.();
    /*
     * 20261117 橘子：「界面占着 xi-qq 这条，很多次了，不能不能不出现」。
     * 想根治得知道宿主 `agents` 服务到底有没有「把别人手里的会话收回来」的办法
     * （11-07 只查到 create/resume/get/list/register，没有 release）。先打一次能力清单，
     * 重启后看日志再决定怎么写——别凭 11-07 的旧结论盲改。
     */
    if (!globalThis.__xiAgentsApiLogged) {
      globalThis.__xiAgentsApiLogged = true;
      try {
        log.info(`[诊断] agents 服务能力：${Object.keys(ctx?.agents ?? {}).join(',') || '（空）'}`);
      } catch {
        /* 打不出来就算了 */
      }
    }
    const agentOptions = selection && selection.provider ? selection : undefined;
    const setup = agentSetup(resolved);
    /** @type {any} */
    let lastError;

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        if (config?.resumeSession !== false) {
          try {
            const handle = await ctx.agents.resume({ resumeSessionId: seed, agentOptions, setup });
            log.info(`续接磁盘会话「${seed}」（接着上次的聊）`);
            return handle;
          } catch (error) {
            const text = String(error?.message ?? error);
            // 只有「这条会话不存在」才该退回新建；其它错误（持久化没配、被占用）不能吞
            if (!/not\s*found|no such|does not exist|enoent|missing/i.test(text)) throw error;
            log.info(`磁盘上没有「${seed}」，新建一条`);
          }
        }
        return await ctx.agents.create({
          sessionId: seed,
          agentOptions,
          meta: {
            cwd: core?.paths?.repoRoot ?? path.resolve(HERE, '../..'),
            ...(resolved?.id ? { agentPreset: resolved.id } : {}),
          },
          setup,
        });
      } catch (error) {
        lastError = error;
        const text = String(error?.message ?? error);
        /*
         * 被界面占着：`shareWithUi` 下我们说完就放手，但两边正好撞上时宿主会报
         * `SessionAlreadyOwnedError`（界面侧叫 `session/writer-held`）。
         * 20261107 晚实测：**他就在界面里和这条 `xi-qq` 说话**，我们每轮跑几十秒，
         * 那段时间 QQ 一句都进不来——所以只等 5 秒，等不到就换备用会话，不能让他一直等。
         */
        if (/writer-held|already\s*owned|alreadyowned|占着|被占用/i.test(text)) {
          log.info(`「${seed}」这会儿被界面占着，等一下再试（第 ${attempt} 次）`);
          await new Promise((resolve) => setTimeout(resolve, 1000));
          continue;
        }
        if (!/no agent factory/i.test(text)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
    /*
     * 20261107 18:45（橘子：「还是不行」）：死等没用——占着它的就是他界面里那条会话，
     * 他在那边说话、我们这边就一直拿不到。所以降到 5 秒，超了就**换一条备用会话**接着回，
     * 宁可这一句的上下文缺一段，也别让他连问三句都听不到人声。
     */
    const lastText = String(lastError?.message ?? lastError ?? '');
    if (/writer-held|already\s*owned|alreadyowned/i.test(lastText)) {
      /*
       * 20261117 橘子：「界面占着 xi-qq 这条，很多次了，不能不能不出现」。
       *
       * 宿主确实没有「把别人手里的写句柄收回来」的接口（11-07 查过：只有
       * create / resume / get / list / register）。但界面开着这条时，**它的 agent 就在同一个进程里**
       * ——不用抢句柄，直接把这一轮投给它跑：上下文还是同一条（不另起会话、不丢原话），
       * 界面那头看到的也是同一段对话，QQ 这边照样能出声。
       *
       * 只在「能拿到活 agent」时才这么做；拿不到就按原样如实报（不假装接上了）。
       */
      const liveAgent = (() => {
        try {
          const get = ctx?.agents?.get;
          return typeof get === 'function' ? (get.call(ctx.agents, seed) ?? null) : null;
        } catch (error) {
          log.warn(`拿不到「${seed}」的活 agent：${String(error)}`);
          return null;
        }
      })();
      if (liveAgent && typeof liveAgent.followup === 'function') {
        log.info(`「${seed}」被界面占着，直接投给它那条活的 agent（不抢写句柄、上下文不断）`);
        // dispose 故意是空的：这个 agent 归界面所有，我们不能替它关
        return { agent: liveAgent, dispose: async () => {} };
      }
      throw new Error(
        `界面那边把「${seed}」这条会话占住了（写句柄只有一个），等 5 秒也没让开——界面里别打开这条，开别的会话；这边才是我的真身`,
      );
    }
    throw lastError ?? new Error('openAgent 重试失败');
  };

  /** 同一段对话复用一个 agent（闲置 20 分钟才释放） */
  const conversationPool = createConversationPool({
    idleMs: Math.max(60_000, Number(config?.sessionIdleMinutes ?? 720) * 60_000),
    maxSize: Math.max(1, Number(config?.maxConversations ?? 20)),
    logger: log,
    createAgent: async (seed) => {
      const resolved = await ctx.agentPresets.resolve();
      const handle = await createWithSessionFallback((sessionId) => openAgent(resolved, sessionId), seed);
      return { handle, sid: handle.agent.session?.id };
    },
  });

  /** 会话交接服务（xi-handoff）；没装 / 没开 rollover 时是 null，调用方直接退化成原样 */
  const handoffService = () => {
    try {
      return ctx.get?.('xiHandoff', false) ?? null;
    } catch {
      return null;
    }
  };
  const rolloverService = () => handoffService()?.session ?? null;

  /** 压缩兜底用的取消信号：插件卸载时中止，别让压缩请求挂着 */
  const compactSignal = new AbortController();
  try {
    ctx.on?.('dispose', () => compactSignal.abort());
  } catch {
    /* 事件挂不上就算了，压缩失败也只是 warn */
  }

  /**
   * 轮末判断要不要换会话（Phase 2a）；换不动就按 Y3 兜底，看要不要临时压一次。
   *
   * token 用量走宿主 `tokenMeter.measure(session).totalTokens`，
   * 窗口大小走 `session.requestContext().contextWindow`（dsh-acp 也是这么取的）。
   * 任何一步拿不到就**不切也不压**——宁可少做一次，也不在量不准的时候动她的上下文。
   */
  const rollAfterTurn = async (roller, baseSeed, handle, sid) => {
    try {
      const meter = ctx.get?.('tokenMeter', false);
      const session = handle?.agent?.session;
      const measure = typeof meter?.measure === 'function' && session ? meter.measure(session) : null;
      const tokens = Number(measure?.totalTokens ?? 0) || 0;
      const window =
        Number(
          (typeof session?.requestContext === 'function' ? session.requestContext()?.contextWindow : 0) ?? 0,
        ) || 0;
      const rolled = await roller.maybeRoll({ base: baseSeed, sessionId: sid, tokens, contextWindow: window });
      // 20261125：把量摊开写清楚——不然「怎么还不换会话」只能靠猜
      log.debug(
        `这一段的上下文：${tokens} / ${window}${
          window > 0 ? `（${Math.round((tokens / window) * 100)}%）` : ''
        }（${sid}）`,
      );
      if (rolled) {
        log.info(`换会话：${rolled.from} → ${rolled.to}（${rolled.reason}）；下一句起用新会话`);
        return true;
      }
      // 兜底压缩挪到 compactAfterTurn（20261125：它不该挂在 roller 上）
      return false;
    } catch (error) {
      log.warn(`换会话判断失败（继续用当前会话）：${String(error)}`);
      return false;
    }
  };

  /**
   * 兜底压缩：每轮结束都查一次，**不挂在 xi-handoff 上**。
   *
   * 20261125 真机：上下文涨到 97 万 token，每轮都在限速排队 + 180 秒超时，
   * 回复被「先按已收到的发」顶成空——她那句话根本没送到橘子手上。
   * 打开 `emergencyCompact` 之后发现**仍然不压**：因为原来这段塞在 `rollAfterTurn` 里，
   * 而那个函数只在 `xi-handoff` 的 rollover 可用（`roller` 非空）时才被调用，
   * 默认 `roller` 就是 null，压缩代码一行都没跑过。
   * 现在抽出来单独调，和换不换会话无关。
   */
  const compactAfterTurn = async (handle, sid) => {
    try {
      const meter = ctx.get?.('tokenMeter', false);
      const session = handle?.agent?.session;
      const measure = typeof meter?.measure === 'function' && session ? meter.measure(session) : null;
      const tokens = Number(measure?.totalTokens ?? 0) || 0;
      const window =
        Number(
          (typeof session?.requestContext === 'function' ? session.requestContext()?.contextWindow : 0) ?? 0,
        ) || 0;
      await emergencyCompact({
        enabled: config?.emergencyCompact === true,
        at: Number(config?.emergencyCompactAt ?? DEFAULT_COMPACT_AT),
        tokens,
        contextWindow: window,
        compaction: (() => {
          try {
            return ctx.get?.('compaction', false) ?? null;
          } catch {
            return null;
          }
        })(),
        agent: handle?.agent,
        signal: compactSignal.signal,
        commandId: randomUUID(),
        logger: log,
      });
    } catch (error) {
      log.warn(`兜底压缩检查失败（继续用当前会话）：${String(error)}`);
    }
  };

  /** 等一轮回复超时（毫秒）。超时先按已收到的话发出去，别让消息永远卡住 */
  const REPLY_TIMEOUT_MS = 180_000;
  /**
   * 20261125：投给界面那条活 agent 时，界面自己那一轮结束会让 `whenIdle()` 先落定，
   * 我们这句还在队列里。宽限这么久等我们自己的 `turn/start`，等不到才认输收尾。
   */
  const REPLY_GRACE_MS = 15_000;
  /**
   * 20261125：这一轮已经开始跑、但一时间一个事件都没有（模型在长思考）时，
   * 这么久没动静才认「跑完了但没 emit turn/end」，按已收到的收尾。
   */
  const REPLY_SILENCE_MS = 60_000;
  /** 20261125：收到文本之后再没新内容，这么久就收尾 */
  const REPLY_SETTLE_MS = 3_000;

  /**
   * 等「记忆 / 心情」就绪（最多 3 秒）。
   *
   * 为什么需要：`xi-memory` 的 `connect()` 是异步 fire-and-forget，`mood.init()` 也是。
   * dsh 刚起来的前几秒收到消息时，`refreshForTopic()` 会因为 `ready=false` 直接 return，
   * `describe()` 也会返回空串——那几轮她**既没记忆也没心情**，看起来只是「今天有点冷淡」。
   *
   * 超时就照常走（宁可少带记忆，也不能让消息卡住）。
   */
  const waitForReady = async (timeoutMs = 3000) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const memoryReady = ctx.xiMemory?.ready !== false;
      const personaReady = ctx.get?.('xiPersona', false)?.ready !== false;
      if (memoryReady && personaReady) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  };

  /**
   * 同一会话串行执行（保证上下文顺序）。
   *
   * 旧栈 `chat.ts`：`await runInSessionQueue(ctx.sessionId, ...)`——
   * 注释写着「同一会话内串行调用 Agent，保证上下文顺序」。
   * 不做的话，他连发两条会起两个 agent 并发处理，回复可能倒着来。
   */
  const sessionQueues = new Map();
  const runInSessionQueue = (key, task) => {
    const prev = sessionQueues.get(key) ?? Promise.resolve();
    const next = prev.then(task, task).catch(() => undefined);
    sessionQueues.set(key, next);
    void next.finally(() => {
      if (sessionQueues.get(key) === next) sessionQueues.delete(key);
    });
    return next;
  };

  /**
   * 收这一轮的 assistant 文本。
   *
   * **必须有兜底**：`whenIdle()` 可能 reject（agent 崩了 / 流断了）或永远不 resolve。
   * 之前只写了 `.then()` 没 `.catch()`——一次失败，这个 Promise 就永远挂着，
   * 那条消息的 handler 不结束、agent 也不 dispose（20261102 审计发现）。
   */
  const collectReply = (handle, sessionId, timeoutMs = REPLY_TIMEOUT_MS) =>
    new Promise((resolve) => {
      const parts = [];
      let done = false;
      let off = null;
      let timer = null;
      let settle = null;
      let sawText = false;
      let emptyTurns = 0;
      /*
       * 20261125 第三版（19:32 实测：turn 认到了、followup 2ms 返回、还是「没产出回复文本」）：
       * 不再和轮号对齐了——宿主给的事件里 `turn/end` 落得比模型产出还早（日志里 turn=170
       * 开跑 2ms 就结束），按「轮」收必然收空。
       *
       * 改成**按内容 + 静默**收：只认这条会话的 assistant/message 文本，
       *   - 收到文本 → 3 秒没新内容就收；
       *   - 一轮结束但没文本 → 再给 15 秒等下一轮（重问/排队都可能晚到）；
       *   - 连着两轮结束都没文本 → 才认输；
       *   - 一直在出事件 → 60 秒静默兜底；硬上限仍是 timeoutMs。
       * 同时把每个事件都打一条 debug：下次看日志能直接看出宿主到底发了什么。
       */
      const finish = (why) => {
        if (done) return;
        done = true;
        log.debug(`收回复收尾（${why ?? '?'}）：${parts.length} 段文本 / ${parts.join('').length} 字（${sessionId}）`);
        try {
          if (typeof off === 'function') off();
        } catch {
          /* 忽略 */
        }
        if (timer) clearTimeout(timer);
        if (settle) clearTimeout(settle);
        resolve(parts.join(''));
      };

      const arm = (ms, why) => {
        if (settle) clearTimeout(settle);
        settle = setTimeout(() => finish(why), ms);
        settle.unref?.();
      };

      off = ctx.on?.('session/event', (session, event) => {
        if (String(session?.id) !== sessionId) return;
        try {
          const type = String(event?.type ?? '');
          const turn = Number(event?.data?.turn ?? 0);
          log.debug(`这一轮的会话事件 ${type} turn=${turn}（${sessionId}）`);
          if (type === 'assistant/message') {
            for (const block of event.data?.message?.content ?? []) {
              if (block?.type === 'text' && block.text) {
                parts.push(block.text);
                sawText = true;
              }
            }
            arm(sawText ? REPLY_SETTLE_MS : REPLY_SILENCE_MS, sawText ? '收到文本后静默' : '还没文本');
            return;
          }
          if (type === 'turn/end') {
            if (sawText) {
              finish('这一轮结束');
              return;
            }
            emptyTurns += 1;
            if (emptyTurns >= 2) {
              finish('连着两轮结束都没有文本');
              return;
            }
            arm(REPLY_GRACE_MS, '空轮结束后等下一轮');
            return;
          }
          arm(REPLY_SILENCE_MS, '长时间没动静');
        } catch {
          /* 忽略 */
        }
      });

      // 空闲信号只当「该来点动静了」的提醒，真收尾看上面的事件
      Promise.resolve(handle.agent.whenIdle()).then(
        () => {
          if (!done) arm(REPLY_GRACE_MS, '空闲信号落定，等这一轮开始');
        },
        (error) => {
          log.warn(`等回复时出错，先按已收到的发：${String(error)}`);
          reportFailure('reply_failed', String(error?.message ?? error), error);
          finish('whenIdle 出错');
        },
      );

      timer = setTimeout(() => {
        log.warn(`等回复超时（${Math.round(timeoutMs / 1000)}s），先按已收到的发`);
        finish('硬超时');
      }, timeoutMs);
      timer.unref?.();
    });

  /*
   * 本轮会话上下文：工具层（画图、表情包）靠它知道「这句话是谁发的、私聊还是群」。
   * 只在这一轮活着；`finally` 里清空，绝不让下一条消息看到上一条的上下文。
   */
  const turns = createTurnContext();
  try {
    ctx.provide?.('xiTurn', turns);
    // 同进程里的插件用 ctx.get('xiTurn') 拿不到（20261104 实测），挂一条 globalThis 兜底通道
    try { (globalThis)[Symbol.for('xi.turn')] = turns; } catch { /* 挂不上就算了 */ }
  } catch (error) {
    log.warn(`provide('xiTurn') 失败（工具会看不到本轮上下文）：${String(error)}`);
  }

  /*
   * agent trace（等价搬旧栈 `src/agent/trace.ts` 的落盘那一半）：一轮一行，
   * 落 `data/logs/agent-trace-YYYY-MM-DD.jsonl`，周视图靠它统计「她自己起了几轮」。
   * 只记她自己的会话（xi-main / xi-group-* / private:* / self:*），UI 会话与子代理不记；
   * 采集与写盘都在 try 里，绝不影响回话。
   */
  const trace = createDialogTrace({
    // 周视图读的是 data/logs（不是 xi-core 的 data/xi-logs，那是插件日志）
    dir:
      process.env.AGENT_TRACE_DIR ||
      path.join(core?.paths?.dataRoot ?? path.resolve(HERE, '../../data'), 'logs'),
    log,
  });
  try {
    ctx.provide?.('xiTrace', trace);
  } catch (error) {
    log.warn(`provide('xiTrace') 失败（她自己起的轮次会被记成他叫的）：${String(error)}`);
  }
  ctx.on?.('session/event', (session, event) => trace.onEvent(session, event));

  /*
   * 给别的插件用的「让她说一句」入口（出图推送 B 方案，20261105 橘子拍板）：
   * 图好了之后由她自己讲一句，不拿写死的话替她说。
   * 只对橘子私聊；这一轮有人的话正在跑就跳过（等她那轮结束、下一轮自己看到结果）。
   */
  const privateWake = createPrivateWake({
    ownerQq: Number(core?.ownerQq ?? 0) || 0,
    acquire: async (seed) => conversationPool.acquire(`private:${Number(core?.ownerQq ?? 0) || 0}`, seed),
    followup: async (handle, prompt) =>
      handle.agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'system' },
      }),
    collectReply,
    isBusy: () => turns.get() !== null,
    logger: log,
  });
  try {
    ctx.provide?.('xiDialog', {
      /** 往她私聊会话里插一轮，拿她那句话回来（发不发由调用方决定） */
      wakePrivate: {
        available: () => privateWake.available(),
        wake: async (/** @type {string} */ hint, /** @type {any} */ opts) => {
          try {
            return await privateWake.wake(hint, opts);
          } finally {
            // 共用模式：这一轮说完也放手，别把 xi-main 的写句柄扣着（界面打不开）
            if (config?.shareWithUi !== false) {
              try {
                await conversationPool.release(`private:${Number(core?.ownerQq ?? 0) || 0}`);
              } catch {
                /* 放不掉不影响这一轮 */
              }
            }
          }
        },
      },
    });
  } catch (error) {
    log.warn(`provide('xiDialog') 失败（出图推送会退化成等她下一轮）：${String(error)}`);
  }

  ctx.on?.('xi/message', async (payload) => {
    const messageType = payload?.message_type;
    if (messageType !== 'private' && messageType !== 'group') return;
    /*
     * 群聊整块禁用（20261117 橘子定：以后只单聊）。
     * 在这里就丢：不落库、不建群会话、不注入群语气，也就不存在「界面开着群会话把 QQ 挡住」那件事。
     * 私聊一条路都不受影响。
     */
    if (messageType === 'group' && config?.groupEnabled !== true) return;

    let text = extractPlainText(payload.message).trim();

    /*
     * 游戏喊停（20261107 橘子问「我说玩他还一直玩？」之后补）：
     * 他的消息在宿主里是**排队/steer**进来的——她一轮里连着几步工具调用时，
     * 那句「别玩了」要等这一轮跑完才被读到，看上去就是「喊了还不停」。
     * 所以这里在**收到消息的当下**就落一个盘上的标记，游戏工具每步都看得见：
     *   他说别玩 → 写 `data/PLAY_STOP`；他说接着玩/去玩 → 删掉它。
     */
    if (messageType === 'private') {
      const ownerQqNum = Number(core?.ownerQq ?? 0) || 0;
      const fromOwner = ownerQqNum > 0 && Number(payload.user_id) === ownerQqNum;
      if (fromOwner && text) {
        try {
          const { writeFile, unlink } = await import('node:fs/promises');
          const stopFile = path.join(String(core?.paths?.repoRoot ?? process.cwd()), 'data', 'PLAY_STOP');
          if (/(别玩了|别玩啦|先别玩|不玩了|停一下|等一下|等会再玩)/.test(text)) {
            await writeFile(stopFile, String(Date.now()), 'utf8');
            log.info('他喊停了：写 data/PLAY_STOP（游戏工具下一步就停）');
          } else if (/(去玩吧|去玩会|玩吧|接着玩|继续玩|再玩一局)/.test(text)) {
            await unlink(stopFile).catch(() => undefined);
            log.info('他说可以玩：清掉 data/PLAY_STOP');
          }
        } catch (error) {
          log.warn(`喊停标记没写进去：${String(error)}`);
        }
      }
    }
    const segments = Array.isArray(payload.message) ? payload.message : [];
    const hasImage = segments.some((segment) => String(segment?.type ?? '') === 'image');

    /*
     * 语音：私聊先转成文字，再当他的话用（等价旧栈 `src/plugins/chat.ts` 658-674）。
     * 群里不转（旧栈同口径：不默认开群语音）；转不了就说一句「没听清」，别当没这回事。
     * 这一块在「只发图不说话也算一条」之前：纯语音消息的 text 本来就是空的。
     */
    const records = segments
      .filter((segment) => String(segment?.type ?? '') === 'record')
      .map((segment) => String(segment?.data?.url ?? segment?.data?.file ?? '').trim())
      .filter(Boolean);
    if (records.length > 0) {
      let voice = null;
      try {
        voice = ctx.get?.('xiVoice', false) ?? null;
      } catch {
        voice = null;
      }

      let voiceText = '';
      let voiceNote = '';
      if (messageType === 'private' && voice?.asr) {
        try {
          const outcome = await voice.asr.transcribeRecord({ url: records[0] });
          if (outcome.ok && outcome.text) {
            voiceText = outcome.text;
            log.info(`语音转写完成：${Math.round(outcome.durationSec)}s → ${outcome.text.length} 字（${outcome.seconds}s）`);
          } else {
            voiceNote = '（他发来一条语音，我这边没听清）';
            log.info(`语音转写没成功：${outcome.ok ? '内容是空的' : outcome.reason}`);
          }
        } catch (error) {
          voiceNote = '（他发来一条语音，我这边没听清）';
          log.warn(`语音转写出错：${String(error)}`);
        }
      } else {
        voiceNote = messageType === 'group' ? '（群里有人发了一条语音）' : '（他发来一条语音）';
      }

      text = [voiceText, text].filter(Boolean).join('\n') || voiceNote || text;
    }

    // 只发图不说话也算一条消息（旧栈就是这样：她会描述图里有什么）
    if (!text && !hasImage) return;

    /* ── /phone 指令（旧栈 src/plugins/phone.ts 等价搬迁；只有橘子、只私聊） ── */
    const phoneCommand = parsePhoneCommand(text);
    if (phoneCommand) {
      const phoneService = (() => {
        try {
          return ctx.get?.('xiPhone', false) ?? null;
        } catch {
          return null;
        }
      })();
      const ownerQq = Number(core?.ownerQq ?? 0);
      const isPrivate = messageType === 'private';
      const fromOwner = ownerQq > 0 && Number(payload.user_id) === ownerQq;
      const say = async (t) => {
        try {
          const message = [{ type: 'text', data: { text: t } }];
          if (isPrivate) await ctx.xiOnebot.sendPrivateMsg(Number(payload.user_id), message);
          else await ctx.xiOnebot.sendGroupMsg(Number(payload.group_id), message);
        } catch (error) {
          log.warn(`/phone 回话发不出去：${String(error)}`);
        }
      };

      // 手机结果含截图和个人信息：群里一律不动手；不认识的人也不给用
      if (!isPrivate) {
        if (fromOwner) await say('手机的事咱们私聊说，群里我不操作，也不发截图。');
        return;
      }
      if (!fromOwner) {
        await say('手机只有橘子能操作哦。');
        return;
      }
      if (!phoneService) {
        await say('手机操控没开哦（在插件配置里打开「手机操控总开关」再用）。');
        return;
      }

      const task = phoneCommand.task;
      if (!task || /^(help|帮助|\?)$/i.test(task)) {
        await say(PHONE_USAGE);
        return;
      }
      if (/^(status|状态)$/i.test(task)) {
        try {
          await say(await phoneService.status());
        } catch (error) {
          await say(`连不上模拟器：${String(error?.message ?? error)}`);
        }
        return;
      }
      if (/^(stop|停止|取消)$/i.test(task)) {
        // 硬开关：正在跑的那一轮下一步就会被拦下（旧栈 noteStop + markPhoneStopped 同款）
        const key = `private:${payload.user_id}`;
        phoneService.playSession?.noteStop?.(key, '/phone stop');
        phoneService.playSession?.markPhoneStopped?.(key);
        await say('好，停下了。');
        return;
      }

      // 其余：把任务当成这一轮的话交给对话 Agent，由她一步一步做
      log.info(`/phone 任务：${task.slice(0, 60)}`);
      text = task;
    }

    /*
     * 群聊先过「该不该接」（旧栈硬规则：群里不主动抢话）：
     * 没 @ 她、也没叫她名字，就不进队列、不花模型钱。私聊不受影响。
     */
    const called = shouldReply({
      messageType,
      segments: payload.message,
      text,
      selfId: ctx.xiOnebot?.selfId ?? payload.self_id,
      botName,
      mode: String(config?.groupReply ?? 'at'),
    });

    let autoSpoke = false;
    if (messageType === 'group') {
      const groupId = Number(payload.group_id);
      const name = speakerNameOf(payload);
      const prior = renderGroupContext(groupId);
      // 不管接不接，先记进缓冲：她得知道群里前面在聊什么
      pushGroupLine(groupId, name, text);

      /*
       * 她睡着时，群里的普通消息也不叫醒她（只记着）；只有他本人喊「醒醒」才醒。
       * 不然「她说去睡了」之后群里还会冒出她的回复，一眼假。
       */
      const sleepingPersona = ctx.get?.('xiPersona', false);
      if (sleepingPersona?.isSleeping?.()) {
        const fromOwner = Number(payload.user_id) === Number(core?.ownerQq ?? 0);
        if (fromOwner && sleepingPersona.isWakeCommand?.(text)) {
          sleepingPersona.wake?.('被叫醒');
        } else {
          persistGroupLine(payload, text);
          log.debug(`她在睡，群里这句先记着（不接，群 ${groupId}）`);
          return;
        }
      }

      // 她上一句说完、下一条又不是接她的话 → 记一笔「被无视」（同一句只难受一次）
      const own = groupOwnLine.get(groupId);
      if (own && called) own.noted = true; // 有人接她了，这句不算被无视
      if (own && !own.noted && !called) {
        own.noted = true;
        try {
          ctx.get?.('xiPersona', false)?.noteGroupEvent?.('ignored', false);
          log.debug(`群 ${groupId}：她说完没人接，心里有点闷`);
        } catch {
          /* 心情没接上不影响听消息 */
        }
      }

      if (!called) {
        const speak = await maybeAutoSpeak(payload, text, name, prior);
        if (!speak) {
          log.debug(`群里没叫她（群 ${groupId}），这句不接（已记着）`);
          persistGroupLine(payload, text);
          return;
        }
        autoSpoke = true;
      }
    } else if (!called) {
      return;
    }

    // 手机域先过一句：喊停 / 教学模式 / 「这条是不是在回答她的提问」
    const phone = (() => {
      try {
        return ctx.get?.('xiPhone', false) ?? null;
      } catch {
        return null;
      }
    })();
    if (phone && messageType === 'private') {
      try {
        // 手机有动静时这一步会问一次小模型判意图（B4），所以是 await
        const inbound = await phone.handleIncoming?.(text, `private:${payload.user_id}`);
        if (inbound?.consumed) {
          // 这条是手机提问的回答：交给工具，不再另起一轮对话（旧栈 chat.ts 同款）
          try {
            const written = ctx.xiMemory?.appendMessage?.({
              sessionId: `private:${payload.user_id}`,
              role: 'user',
              content: text,
              clientId: `qq:${payload.message_id ?? text}`,
            });
            if (written && typeof written.catch === 'function') written.catch(() => undefined);
          } catch {
            /* 落库失败不影响把回答交给工具 */
          }
          log.info('这条是手机提问的回答，已交给工具，不再另起一轮');
          return;
        }
      } catch (error) {
        log.warn(`手机域处理失败（不影响回话）：${String(error)}`);
      }
    }

    // 同一会话串行：他连发两条时，回复不能乱序、上下文不能错位（旧栈 runInSessionQueue 同款）
    const conversationKey = messageType === 'group' ? `group:${payload.group_id}` : `private:${payload.user_id}`;
    const queueKey = conversationKey;
    return runInSessionQueue(queueKey, async () => {
      // 0. 指令检测（私聊才处理）：醒醒 / 在忙 / 忙完了
      const persona = ctx.get?.('xiPersona', false);

      /*
       * 她睡着时的普通消息：只落库、不回复（零 token），也不叫醒她。
       * 「醒醒 / 起床」是例外——下面会叫醒她并正常回这一句。
       */
      if (persona && messageType === 'private' && persona.isSleeping?.() && !persona.isWakeCommand?.(text)) {
        try {
          const written = ctx.xiMemory?.appendMessage?.({
            sessionId: `private:${payload.user_id}`,
            role: 'user',
            content: text,
            clientId: `qq:${payload.message_id ?? text}`,
          });
          if (written && typeof written.catch === 'function') written.catch(() => undefined);
        } catch {
          /* 落库失败也不回复 */
        }
        log.info('她在睡，这条先记着（不回复）');
        return;
      }
      if (persona && messageType === 'private') {
        try {
          if (persona.isWakeCommand?.(text)) {
            persona.wake?.('被叫醒');
            log.info('她醒了（收到叫醒指令）');
          }
          const busy = persona.detectOwnerBusyCommand?.(text);
          if (busy === 'busy') {
            persona.noteOwnerBusy?.(30, '他说在忙');
          } else if (busy === 'free') {
            persona.clearOwnerBusy?.('他说忙完了');
          }
        } catch (error) {
          log.warn(`指令检测失败：${String(error)}`);
        }
      }

      try {
        // 1. 等她「醒过来」：记忆连上、心情读完盘再组上下文；
        //    3 秒还没好就照常走（宁可少带记忆，也不让消息卡住）
        const ready = await waitForReady(3000);
        if (!ready) log.warn('记忆 / 心情 3 秒内没就绪，这一轮先不带（冷启动竞态）');

        // 1.5 情绪信号：他的话会让她有反应（被硬逼 / 被夸 / 说睡了 / 哄）；
        //     群友的话交给语气判定（判不准只记慢变量，几小时自己淡掉）
        let forcedThisTurn = false;
        try {
          const speakerIsOwner = messageType === 'private' || Number(payload.user_id) === Number(core?.ownerQq);
          if (persona && speakerIsOwner) {
            const reaction = persona.observeMessage?.(text) ?? {};
            forcedThisTurn = reaction.forced === true;
          } else if (persona?.judgeGroupTone && messageType === 'group') {
            const speaker = String(payload.sender?.card || payload.sender?.nickname || payload.user_id || '群友');
            const tone = await persona.judgeGroupTone({ speaker, text, recent: '' });
            if (tone) {
              const event =
                tone.tone === 'hostile'
                  ? 'hostile'
                  : tone.tone === 'cold'
                    ? 'cold'
                    : tone.sad
                      ? 'sad'
                      : tone.warmth === 'praise'
                        ? 'praise'
                        : tone.warmth === 'reply'
                          ? 'reply'
                          : 'chat';
              persona.noteGroupEvent?.(event, false);
            }
          }
        } catch (error) {
          log.warn(`情绪信号处理失败（不影响回话）：${String(error)}`);
        }

        // 2. 按话题「想起」：记住的是**这个场景**的记忆（群里只用群里可见的，绝不回落到私聊）
        const scope = messageType === 'group' ? `group:${payload.group_id}` : 'private';
        await ctx.xiMemory.refreshForTopic(text, scope);

        // 3. 取这段对话的 agent（同一段复用，闲置才释放）：她才记得刚才聊了什么
        //    会话滚动（Phase 2a）：私聊先问映射「这条基础会话现在落到哪个 dsh id」；
        //    xi-handoff 里 rollover 没开时它返回 null，这里就完全退化成原样。
        const baseSeed = sessionSeedOf(messageType, payload);
        const roller = messageType === 'private' ? rolloverService() : null;
        let activeSeed = baseSeed;
        if (roller) {
          try {
            activeSeed = String((await roller.resolve(baseSeed)) ?? '') || baseSeed;
          } catch (error) {
            log.warn(`问会话映射失败（这轮用原会话）：${String(error)}`);
          }
        }
        let conversation = await conversationPool.acquire(conversationKey, activeSeed);
        if (roller && activeSeed !== baseSeed && conversation.sid && conversation.sid !== activeSeed) {
          // 池里还是换会话前那条 agent：放掉，按新 id 重开（避免「映射换了、人还是旧的」）
          await conversationPool.release(conversationKey);
          conversation = await conversationPool.acquire(conversationKey, activeSeed);
        }
        const handle = conversation.handle;
        const sid = conversation.sid;
        // 20261125：归档的会话不许跑模型步，投之前先给它解档（不然这一轮必空）
        await ensureSessionActive(sid);

        // trace 记「他这句原话」：写在 followup 之前，turn/start 会把它带进这一轮
        trace.noteUserText(sid, text);

        /*
         * 交接块：刚换过会话的**第一轮**带一次（橘子定「只注一次」）。
         * 贴在他说的话前面，并明确写「这不是他刚说的」——不这么做她会把摘要当成他的原话背下来。
         */
        let outgoing = text;
        if (roller) {
          try {
            const svc = handoffService();
            const block = String((await roller.takePending(sid)) ?? '').trim();
            if (block) {
              outgoing = svc?.wrapHandoff ? svc.wrapHandoff(block, text) : text;
              log.info(`新会话第一轮：带了一段交接（${block.length} 字）`);
            }
          } catch (error) {
            log.warn(`取交接块失败（这轮先不带）：${String(error)}`);
          }
        }

        /*
         * 这一轮带的图（V2）：从 QQ 消息段里挑 → 下载 → 交给宿主附件服务，
         * 拿到的引用就是消息里的 `{ type: 'image', attachment }` 块；
         * 同时进 `xiTurn.imageRefs`，`image_edit` 靠它取回字节。
         * 任何一张没带上都只跳过它自己——**不能因为一张图炸掉整轮**。
         */
        /** @type {any[]} */
        let imageBlocks = [];
        /** @type {any[]} */
        let imageRefs = [];
        /** @type {string[]} */
        let imagePaths = [];
        if (config?.seeImages !== false && hasImage) {
          try {
            const attachments = (() => {
              try {
                return ctx.get?.('attachments', false) ?? null;
              } catch {
                return null;
              }
            })();
            // 降级另存要落在 xi-image 的白名单目录里（jobs 只认 uploadsDir 底下）
            const inboxDir = (() => {
              try {
                return String(ctx.get?.('xiImage', false)?.imageInboxDir?.() ?? '').trim() || undefined;
              } catch {
                return undefined;
              }
            })();
            const admitted = await admitInboundImages(segments, {
              attachments,
              inboxDir,
              maxCount: Number(config?.imageMaxCount ?? 4),
              maxBytes: Number(config?.imageMaxBytes ?? 10 * 1024 * 1024),
              timeoutMs: Number(config?.imageTimeoutMs ?? 8000),
              logger: log,
            });
            imageBlocks = admitted.refs.map((ref) => ({ type: 'image', attachment: ref }));
            imageRefs = admitted.refs.slice();
            imagePaths = admitted.paths.slice();
            if (admitted.notes.length > 0) {
              log.debug(`这一条有 ${admitted.notes.length} 张图没带上：${admitted.notes.join('；')}`);
            }
            if (admitted.refs.length > 0) log.info(`这一轮带了 ${admitted.refs.length} 张图`);
          } catch (error) {
            log.warn(`取入站图片失败（这轮不带图）：${String(error)}`);
          }
        }

        /*
         * 这一轮带的文件（K3，20261118）：QQ 发来的 `file` 段原来被整个跳过——
         * 橘子发了个 txt，她一点反应都没有（不是"读不到"，是"根本没收到"）。
         * 现在落到 `data/inbox`，再在消息里告诉她路径，她用 doc_read / pdf_read 读。
         * 跟图片同口径：拿不到 / 太大 / 下载失败都只记一笔，不炸整轮。
         */
        let fileNote = '';
        const fileSegments = (Array.isArray(payload.message) ? payload.message : []).filter(
          (segment) => String(segment?.type ?? '') === 'file',
        );
        if (fileSegments.length > 0) {
          try {
            const docSvc = (() => {
              try {
                return ctx.get?.('xiDoc', false) ?? null;
              } catch {
                return null;
              }
            })();
            const inboxDir =
              String(docSvc?.inboxDir?.() ?? '').trim() ||
              path.join(core?.paths?.dataRoot ?? path.resolve(HERE, '../../data'), 'inbox');
            const admitted = await admitInboundFiles(payload.message, {
              dir: inboxDir,
              logger: log,
            });
            if (admitted.saved.length > 0) {
              fileNote = describeInboundFiles(admitted.saved);
              log.info(`这一轮带了 ${admitted.saved.length} 个文件`);
            }
            if (admitted.notes.length > 0) {
              log.debug(`有文件没带上：${admitted.notes.join('；')}`);
              fileNote +=
                (fileNote ? '\n' : '') +
                `（另外有文件没拿到内容：${admitted.notes.join('；')}——如实跟他说，别猜里面写了什么。）`;
            }
          } catch (error) {
            log.warn(`取入站文件失败（这轮不带文件）：${String(error)}`);
            fileNote = '（他好像发了个文件，但这边取不到内容；跟他说一声放 data/inbox，别猜。）';
          }
        }

        const content = [];
        if (outgoing) content.push({ type: 'text', text: outgoing });
        content.push(...imageBlocks);
        if (fileNote) content.push({ type: 'text', text: fileNote });
        if (content.length === 0) content.push({ type: 'text', text: '' });

        // 这一轮开始了：工具层从这里读「谁发的 / 群还是私聊 / 说了什么 / 带了哪张图」
        turns.set({
          sessionId: sid,
          speakerQq: Number(payload.user_id ?? 0),
          isGroup: messageType === 'group',
          ...(messageType === 'group' ? { groupId: Number(payload.group_id) } : {}),
          userText: text,
          ...(imagePaths.length > 0 ? { images: imagePaths } : {}),
          ...(imageRefs.length > 0 ? { imageRefs } : {}),
        });

        try {
          // 3. 发消息 + 收回复
          /*
           * 20261105（橘子）：空回复不再一次就判死。模型偶尔会「调了、花了钱、没吐字」，
           * 现在最多重问一次；两次都空才走兜底话术。重问就是把同一句再 followup 一次
           * （对话历史已经在会话里，不会重复记他的原话——原话只在第一次进来时落过库）。
           */
          /*
           * 20261107 12:48（橘子：玩我的世界时「有问题」）：进游戏那一轮她连着调工具，
           * 8 次模型调用、每步 ~7 秒，到 100 秒硬上限还没开口 → 整轮没产出回复文本。
           * 工具多的轮次（进服 / 挖矿 / 连续出牌）本来就慢，100 秒太紧；放宽到 180 秒，
           * 和 REPLY_TIMEOUT_MS 对齐——**宁可多等一会儿，也别让她一句都没说就断**。
           */
          const hardWaitMs = 180_000;
          let reply = '';
          for (let attempt = 1; attempt <= 2; attempt += 1) {
            /*
             * 20261125（橘子：「切对话切完 qq 就没有反应勒」）第三版的真因：
             * dsh 的 `agent-loop` 里，一轮开头 claim 到 0 条消息时直接 `return false` 收尾
             * （`turn()` 里 `phase.step === 0 && messages.length === 0` 那个分支），
             * **不回头看队列**；而 `send()` 的唤醒在 driver 已经 running 时也不 latch。
             * 于是「消息在轮已经开跑、马上收尾」的窗口里投进去 → 那一轮空转结束，
             * 消息躺在 next-turn 里再没人唤醒——日志里就是 turn/start 紧接 turn/end、
             * 2ms 返回、一个字都没有。
             *
             * 所以投之前先等这条 agent 彻底停稳（`whenIdle` 是整轮 activityDone），
             * 最多等 4 秒；它真在忙就排到它忙完再投，别再塞进空轮窗口。
             */
            await Promise.race([
              Promise.resolve(handle.agent.whenIdle()).catch(() => undefined),
              new Promise((resolve) => setTimeout(resolve, 4_000)),
            ]);
            const replyPromise = collectReply(handle, sid);
            /*
             * 20261105 20:33（橘子）：`followup`/`whenIdle` 有「既不回也不报错」的挂死路径
             * （20:28 那次：模型调了两笔钱、之后整轮没声音，一直吊到外层 180 秒）。
             * 每一轮都给硬上限，超时就当这一轮没接上，别让整轮吊死。
             */
            const deadline = new Promise((resolve) => {
              setTimeout(() => {
                log.warn(`等回复超时（${Math.round(hardWaitMs / 1000)}s），先按已收到的发`);
                resolve('');
              }, hardWaitMs);
            });
            const followupAt = Date.now();
            await Promise.race([
              handle.agent.followup({
                id: randomUUID(),
                role: 'user',
                content: attempt === 1 ? content : [{ type: 'text', text: '（接着上面那句，正常回他。）' }],
                source: { kind: 'user' },
              }),
              deadline,
            ]);
            // 20261125：投给界面那条活 agent 时，这句日志能分开「followup 根本没跑」和「跑了但没吐字」
            log.debug(`followup 返回用时 ${Date.now() - followupAt}ms（第 ${attempt} 次）`);
            reply = await Promise.race([replyPromise, deadline]);
            if (String(reply ?? '').trim()) break;
            log.warn(`这一轮没产出回复文本（第 ${attempt} 次）`);
          }

          // 4. 回（dryRun 下由 xi-onebot 落盘，不真发）；超过 1500 字按旧栈切段
          //    先剥 [表情:…] 标记再切：没挑到图时正文照发，但不能把标记原文漏给他看
          const stickers = ctx.get?.('xiStickers', false);
          const clean = typeof stickers?.stripMarkers === 'function' ? stickers.stripMarkers(reply) : stripStickerFallback(reply);
          const replyText = clean.trim();
          /*
           * 表情：标记点到的图要真发出去（20261107 补缺口——之前只剥标记、没有发送）。
           * 关键词从原文里取（`replyText` 已经剥过标记，取不到）。
           */
          const stickerWord = typeof stickers?.parseMark === 'function' ? stickers.parseMark(reply) : null;
          if (replyText) {
            /*
             * 语音：默认一律打字，只有她标了 [语音] 才念（等价旧栈 `chat.ts` 1161-1231）。
             *   - 私聊：服务可用就念；群里：要开关 + 只认橘子 + 冷却。
             *   - 念不出来（太长 / 带代码、列表、链接）→ 退回文字，并说清为什么。
             *   - 合成或发送失败 → 同样退回文字，不沉默。
             * 桌宠的「动嘴」跟着实际发出去的那一版走：念了就跟念的文本，打字就跟文字。
             */
            const voiceWanted = /^\s*\[语音\]/.test(replyText) || replyText.includes('[语音]');
            const spokenBody = voiceWanted ? replyText.replace(/\[语音\]/g, '').trim() : replyText;
            let voice = null;
            try {
              voice = ctx.get?.('xiVoice', false) ?? null;
            } catch {
              voice = null;
            }
            const ownerQqNum = Number(core?.ownerQq ?? 0);
            const speakerIsOwner = ownerQqNum > 0 && Number(payload.user_id) === ownerQqNum;
            const groupIdNum = Number(payload.group_id ?? 0);
            const groupCooling =
              messageType === 'group' &&
              groupIdNum > 0 &&
              Date.now() - (lastGroupVoiceAt.get(groupIdNum) ?? 0) <
                Number(voice?.group?.cooldownSec ?? 120) * 1000;
            const voiceScope = !voice?.tts?.ready
              ? 'none'
              : messageType === 'private'
                ? 'private'
                : voice?.group?.enabled && (!voice?.group?.ownerOnly || speakerIsOwner)
                  ? 'group'
                  : 'none';
            /*
             * 20261107：这行是「他要听声音、她没出声」的诊断口。
             *   wanted=false → 她这条回复没带 [语音]（提示词没教到位 / 她自己选打字）；
             *   ready=false  → 语音服务没挂上或没就绪（xi-voice 没装、引擎没配）。
             * 没有这行，日志里「没发语音」和「发了语音失败」分不开。
             */
            log.info(
              `语音判定：wanted=${String(voiceWanted)} scope=${voiceScope} voice=${voice ? '有' : '没有'} ready=${String(voice?.tts?.ready)} 冷却=${String(groupCooling)}`,
            );
            const voiceCheck =
              voiceWanted && voiceScope !== 'none' && !groupCooling
                ? voice.inspect(spokenBody, voiceScope === 'group' ? voice.group.maxChars : undefined)
                : null;

            if (voiceWanted && voiceScope === 'group' && groupCooling) {
              log.info(`群里语音还在冷却，这条打字发：${payload.user_id}`);
            }
            if (voiceCheck && !voiceCheck.speakable) {
              log.info(`这条改发文字：${voiceCheck.detail}`);
            }

            let voiceSent = false;
            if (voiceCheck?.speakable) {
              try {
                const clip = await voice.tts.synthesize(voiceCheck.spoken);
                const message = [{ type: 'record', data: { file: `base64://${clip.audio.toString('base64')}` } }];
                if (messageType === 'group') await ctx.xiOnebot.sendGroupMsg(Number(payload.group_id), message);
                else await ctx.xiOnebot.sendPrivateMsg(Number(payload.user_id), message);
                voiceSent = true;
                if (messageType === 'private') {
                  try {
                    ctx.get?.('xiLive2d', false)?.speak?.(voiceCheck.spoken);
                  } catch {
                    /* 桌宠动不了嘴不影响已发出的语音 */
                  }
                }
                if (voiceScope === 'group' && groupIdNum > 0) lastGroupVoiceAt.set(groupIdNum, Date.now());
                log.info(`已发语音：${clip.spoken.length} 字 / ${clip.format} / ${voiceScope}`);
              } catch (error) {
                log.warn(`语音没生成出来，改打字：${error instanceof Error ? error.message : String(error)}`);
              }
            }

            if (!voiceSent) {
              // 她想出声但没成：私聊补一句说明，群里安静打字不刷屏（旧栈同款）
              const note =
                voiceWanted && voiceScope === 'private'
                  ? voiceCheck && !voiceCheck.speakable && voiceCheck.reason === 'too-long'
                    ? '\n（太长了，我打字给你）'
                    : '\n（本来想用说的，没发出去，先打字给你）'
                  : '';
              const textToSend = `${spokenBody}${note}`;
              if (messageType === 'private') {
                try {
                  ctx.get?.('xiLive2d', false)?.speak?.(textToSend);
                } catch {
                  /* 桌宠动不了嘴不影响她说话 */
                }
              }
              const chunks = splitChunks(textToSend, chunkSize);
              for (const chunk of chunks) {
                const message = [{ type: 'text', data: { text: chunk } }];
                if (messageType === 'group') {
                  await ctx.xiOnebot.sendGroupMsg(Number(payload.group_id), message);
                } else {
                  await ctx.xiOnebot.sendPrivateMsg(Number(payload.user_id), message);
                }
              }
            }

            /*
             * 表情包真的发出去（等价旧栈 `chat.ts` 1240-1275）：
             *   - 先按编号找（她自己点名那张），找不到再按情绪抽一张；
             *   - 抽不到就不发——不硬凑、也不拿别的图顶；
             *   - **发成功才记使用次数**（发了才算用过，失败不能照样加分）；
             *   - 挂掉只 warn，正文字已经发出去了，不能因为图把这一轮变失败。
             */
            if (stickerWord && stickers?.store) {
              try {
                const byId =
                  typeof stickers.store.pickById === 'function' ? await stickers.store.pickById(stickerWord) : null;
                const hit = byId ?? (await stickers.store.pick(stickerWord));
                if (hit?.buffer?.length) {
                  const message = [{ type: 'image', data: { file: `base64://${hit.buffer.toString('base64')}` } }];
                  if (messageType === 'group') await ctx.xiOnebot.sendGroupMsg(Number(payload.group_id), message);
                  else await ctx.xiOnebot.sendPrivateMsg(Number(payload.user_id), message);
                  await stickers.store.markUsed(hit.sticker?.id ?? '', byId ? 'picked' : 'random');
                  log.info(`已发表情：${stickerWord}${byId ? '（她点名那张）' : ''}`);
                } else {
                  log.debug(`表情包没匹配到：${stickerWord}`);
                }
              } catch (error) {
                log.warn(`表情没发出去：${String(error)}`);
              }
            }
            // 群里她说完这句：记下来，下一次「没人接」或者判断器要看上下文时用
            if (messageType === 'group') {
              const gid = Number(payload.group_id);
              groupOwnLine.set(gid, { text: replyText.slice(0, 120), noted: false });
              pushGroupLine(gid, botName, replyText.slice(0, 120));
            }
            // 这一轮真的聊成了（私聊、出声、不是被硬逼出来的）：活力与情绪回暖。
            // 不做的话，她只会随着时间「被冷落」掉下去，聊多久都拉不回来。
            /*
             * 20261105 21:23 橘子拍板「界面里聊天也算跟你说话」之后，这条改由
             * xi-persona 统一在一轮进来时记（听 session/event 的 user/message），
             * QQ 私聊和界面两个入口都覆盖。这里不再调，避免 QQ 每句被记两次。
             */
          } else {
            log.warn('这一轮没产出回复文本');
            reportFailure('empty_reply', '这一轮没产出回复');
            /*
             * 没接上就直说（用户 20261102 定：不要旧栈那套「诶我卡住了」的随机兜底话术——
             * 有问题直接说，别拿话术糊）。群里不发：一条报错不该变成她在群里突然冒一句。
             */
            if (messageType === 'private') {
              try {
                await ctx.xiOnebot.sendPrivateMsg(Number(payload.user_id), [
                  { type: 'text', data: { text: '刚才那条我没接上，你再说一遍？' } },
                ]);
              } catch (error) {
                log.warn(`没接上也发不出去：${String(error)}`);
              }
            }
          }
        } finally {
          // 这一轮结束：先把上下文清掉（忘清的后果是下一条消息的工具看到上一条的「他刚说过」）
          turns.clear();
          try {
            // 这一轮结束：手机域收尾（释放忙碌 / 任务办完回 idle / 玩耍流水）
            if (messageType === 'private') phone?.settleTurn?.(`private:${payload.user_id}`);
          } catch (error) {
            log.warn(`手机域收尾失败：${String(error)}`);
          }
          // 自主接话那一轮结束：放掉「判断中」的闸，别让这个群再也判断不了
          if (autoSpoke) {
            try {
              groupGateOf(Number(payload.group_id)).setBusy(false);
            } catch {
              /* 忽略 */
            }
          }
          // 这一轮说完了才判断要不要换会话（轮次边界；失败就继续用当前这条）
          if (roller) {
            const rolled = await rollAfterTurn(roller, baseSeed, handle, sid);
            if (rolled) await conversationPool.release(conversationKey);
          }
          // 兜底压缩：跟换会话解耦，每轮都看一次（20261125）
          await compactAfterTurn(handle, sid);
          /*
         * 这一轮正常结束。
         * 共用模式（`shareWithUi`，默认开）：私聊主会话**说完就放手**——宿主一条会话只给
         * 一个写句柄，常驻就等于把 `xi-main` 霸占了，他从界面点开会打不开（16514378）。
         * 下一句 resume 回来，历史从磁盘读回，不丢上下文，只是多一次重建。
         */
        if (
          releaseAfterTurn({
            share: config?.shareWithUi !== false,
            messageType,
            sender: Number(payload.user_id ?? 0),
            ownerQq: Number(core?.ownerQq ?? 0),
          })
        ) {
          await conversationPool.release(conversationKey);
        } else {
          conversationPool.scheduleIdle(conversationKey);
        }
        }
      } catch (error) {
        log.error(`对话处理失败：${String(error)}`);
        if (autoSpoke) {
          try {
            groupGateOf(Number(payload.group_id)).setBusy(false);
          } catch {
            /* 忽略 */
          }
        }
        // 这段对话的 agent 可能已经坏了：立刻丢掉，下一句重建
        await conversationPool.release(conversationKey);
        reportFailure('dialog_failed', String(error?.message ?? error), error);
      }
    });
  });

  // 插件卸载：放掉所有复用的对话 agent（dsh 退出才不会等）
  ctx.on?.('dispose', async () => {
    await conversationPool.disposeAll();
  });

  log.info('xi-dialog 已加载（收 xi/message → 想起 → agent → 回一句，dry-run）');
  if (config?.groupEnabled !== true) log.info('群里一律不接（groupEnabled=false，橘子 20261117 定：只单聊）');
}




