// @ts-check
/**
 * 视频域（迁移中，第一批只做权限门）。
 *
 * 现状（20261106 核对）：**本插件自己注册 `video_understand`**（`index.js` 里 `ctx.tools.register`），
 * 它的实现是 `lib/storyboard.js` → 懒加载 `dsh-video-storyboard` 的 `runStoryboard`。
 * **那个包目前没装进 profile**（`package.json` 依赖与 `node_modules` 里都没有），所以一调就返回
 * 「【没看成】找不到 dsh-video-storyboard」；就算装了，这台公司机器也缺 ffmpeg。
 * 旧注释说的「第三方 bundle 提供 video_probe / video_storyboard / video_zoom / video_locate / video_subtitles」
 * 是另一版计划，那 5 个工具**从来不在当前工具表里**，别照着找。
 *
 * 这个插件同时管权限：`video_*` 只允许
 *   ① 橘子自己的私聊（固定主会话 `xi-main`，或 `private:<橘子QQ>`）；
 *   ② dsh UI 里他自己开的会话（宿主分配 id，只在本机桌面用得到）。
 * 群里、陌生人的私聊一律拒绝，并回一句人话——不是报错，是「这事不在群里办」。
 *
 * 后续（D6 起）：这个插件会长出薄 `xi-video` 服务（出分镜 → 摘要 → 经历 → 分享）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { runStoryboardOnce, findStoryboardEntry } from './lib/storyboard.js';
import { createWatched } from './lib/watched.js';
import { createProgress } from './lib/progress.js';
import { summarize } from './lib/summary.js';
import { describeTranscript } from './lib/transcript-note.js';
import { isOwnerChatSession } from './lib/chat-session.js';
import { applyWatchSignals, scoreVideoMood, WATCH_NOTE_HINT } from './lib/watch-signals.js';
import { BILI_HOME, formatFeedList, parseCards, pickItem } from './lib/browse.js';
import { createWatchJobs, formatWatchHint } from './lib/watch-jobs.js';
import { createClipEditor } from './lib/clip-edit.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 经历层没起来时攒下的「看完的视频」。
 *
 * 20261103：以前 `xiMemory` 没装配就直接跳过——她看完一部片，经历里一条都没有，还没人知道。
 * 现在先攒着，下次能写时补进去。
 */
const pendingWatchExperiences = [];

/** 把攒下的经历逐条补写；写一条失败就停下，下次再试 */
function flushPendingWatch(pending, memory, log) {
  let sent = 0;
  while (pending.length > 0) {
    try {
      memory.noteExperience(pending[0]);
    } catch (error) {
      log?.warn?.(`补写看片经历失败：${String(error)}`);
      break;
    }
    pending.shift();
    sent += 1;
  }
  if (sent > 0) log?.debug?.(`补写了 ${sent} 条看片经历`);
  return sent;
}

export const name = 'xi-video';

/**
 * 除了第三方那批 `video_*`，我们自己注册的视频工具也要过权限门。
 * 名字沿用旧栈（`note_episode` / `watch_progress`），所以用白名单补上。
 */
const GUARDED_TOOL_NAMES = new Set(['note_episode', 'watch_progress', 'clip_edit']);

export const Config = z.object({
  enabled: z.boolean().default(true).description('视频工具权限门（关掉 = 谁都能调 video_*，不建议）'),
  privateSessionId: z
    .string()
    .default('xi-main')
    .description('他的私聊磁盘会话 id（要和 xi-dialog 的同名配置一致）'),
  summaryEnabled: z
    .boolean()
    .default(true)
    .description('看完片子后要不要用文本模型写一段摘要（讲了什么/关键点/一句话推荐）；关掉只给清单'),
  rememberWatch: z
    .boolean()
    .default(true)
    .description('看完一条后记进「经历」、并把摘要里的主题喂给喜好档案（流水，不是读后感）；关掉只给摘要'),
  background: z
    .boolean()
    .default(true)
    .description('交出去就先回「在看了」，切帧/拼图放后台跑，跑完在下一轮上下文里告诉她（关掉 = 同步等结果，最长 180 秒）'),
  wakeOnWatchDone: z
    .boolean()
    .default(true)
    .description('后台看完一条就叫她一次，让她接着刷 / 说两句（睡着或正忙就跳过，等她自己下一轮看到）'),
  clipEditEnabled: z
    .boolean()
    .default(false)
    .description('剪视频工具（trim / concat，本地 ffmpeg、零 token）；默认关，他说要开再开（旧键 CLIP_EDIT_ENABLED）'),
  clipEditDir: z.string().default('').description('输出目录；留空 = data/videos/YYYY-MM-DD/（旧键 CLIP_EDIT_DIR）'),
  clipEditFfmpeg: z.string().default('').description('ffmpeg 路径；留空就用 PATH 里的（旧键 FFMPEG_PATH）'),
  clipEditTimeoutMs: z.number().default(120000).description('单次剪 / 合的超时（旧键 CLIP_EDIT_TIMEOUT_MS）'),
  clipEditMaxBytesMb: z.number().default(300).description('输出大小上限，超了删掉并说明（旧键 CLIP_EDIT_MAX_BYTES）'),
  clipEditMaxDurationSec: z.number().default(60).description('trim 一次最多截多少秒（旧键 CLIP_EDIT_MAX_DURATION_SEC）'),
  clipEditMaxPieces: z.number().default(8).description('concat 一次最多拼几段（旧键 CLIP_EDIT_MAX_PIECES）'),
});

export const inject = ['tools', 'llm', 'agentDefaultModel', 'xiCore'];

/**
 * 这一调该不该拒（纯函数，单测直接调）。
 *
 * @param {string} sessionId 调工具那轮的会话 id（agent.session.id）
 * @param {{ownerQq?:number, privateSessionId?:string}} options
 * @returns {string|null} 拒绝理由；null = 放行
 */
export function videoToolDenial(sessionId, options = {}) {
  const id = String(sessionId ?? '').trim();
  const ownerQq = Number(options.ownerQq ?? 0) || 0;
  const privateId = String(options.privateSessionId ?? '').trim() || 'xi-main';

  if (!id) return '这条会话我认不出来，视频工具只在私聊里用。';

  // 群：一律不看（下片、切帧、出图都花钱，而且群里不该跑这种重活）
  if (id.startsWith('group:') || id.startsWith('xi-group-')) {
    return '群里不看视频哦——视频要下载、要花图片 token，咱们私聊里说。';
  }

  // 私聊：认 QQ 号，只放他一个
  if (id.startsWith('private:')) {
    const raw = id.slice('private:'.length).split(':')[0];
    const qq = Number(raw);
    if (ownerQq > 0 && Number.isFinite(qq) && qq === ownerQq) return null;
    return '视频工具只对橘子开，别人问我就说看不了。';
  }

  // 固定主会话（C4 之后他的私聊就是这条）
  if (id === privateId) return null;

  // 其余是 dsh UI 里他自己开的会话（宿主分配 id）——本机桌面才能用，放行
  return null;
}

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const core = ctx.xiCore ?? ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (/** @type {string} */ t) => ctx.logger?.info?.(`[xi-video] ${t}`),
    warn: (/** @type {string} */ t) => ctx.logger?.warn?.(`[xi-video] ${t}`),
    debug: () => {},
  };

  const cfg = { enabled: true, privateSessionId: 'xi-main', ...(config ?? {}) };
  if (cfg.enabled === false) {
    log.info('视频工具权限门已关闭（video_* 谁都能调）');
    return;
  }

  const ownerQq = Number(core?.ownerQq ?? 0) || 0;

  /** @type {null | (() => void)} */
  let disposeGuard = null;
  try {
    disposeGuard = ctx.tools.guard(
      (/** @type {any} */ exec) => {
        const toolName = String(exec?.name ?? '');
        // 视频域的工具全要过门：第三方是 video_*，我们自己加的（note_episode / watch_progress）用白名单补齐
        if (!toolName.startsWith('video_') && !GUARDED_TOOL_NAMES.has(toolName)) return undefined;

        const sessionId = exec?.agent?.session?.id ?? '';
        const reason = videoToolDenial(sessionId, {
          ownerQq,
          privateSessionId: cfg.privateSessionId,
        });
        if (reason) {
          log.debug(`拒了 ${toolName}（会话 ${String(sessionId)}）：${reason}`);
          return reason;
        }
        return undefined;
      },
    );
  } catch (error) {
    log.warn(`视频工具权限门注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    try {
      if (typeof disposeGuard === 'function') disposeGuard();
    } catch {
      /* 忽略 */
    }
  });

  log.info(`视频工具权限门已就绪：video_* 只允许橘子私聊 / 本机 UI 会话（ownerQq=${ownerQq || '未配'}）`);

  /* ── 薄 xi-video：看一次片子（D6 最小闭环） ──────────────────────── */
  const dataRoot = core?.paths?.dataRoot ?? path.resolve(HERE, '../..', 'data');
  const outDir = path.join(dataRoot, 'video', 'storyboard');

  /*
   * 看过清单（D10，旧栈 src/video/watched.ts 同款）：永久记，不参与缓存清理。
   * 读失败当空的——不能因为一份坏清单就让她看不了片。
   */
  const watched = createWatched({
    file: path.join(dataRoot, 'video', 'watched.json'),
    logger: log,
  });
  void watched.init();

  /*
   * 追更进度（旧栈 src/video/progress.ts 同款）：看到第几集 / 这集讲了什么 / 有谁。
   * 和「看过没」是两件事，所以单独一份文件，最多记 20 部在追。
   */
  const progress = createProgress({
    file: path.join(dataRoot, 'video', 'progress.json'),
    logger: log,
  });
  void progress.init();

  /*
   * 后台看片的任务表（D8）：她交一条就先去刷，跑完下一轮再告诉她。
   * 同时最多 3 条——她自己一分钟连点十条也不该把内存顶爆。
   */
  const jobs = createWatchJobs({ limit: 3 });

  /**
   * 看片结果出来 → 用「系统通知」叫她一次，让她接着刷 / 说两句。
   *
   * 20261106 定的边界（**20261109 橘子改了第 2 条**）：
   *   - 这轮的消息来源是 **system**（`xiDialog.wakePrivate` 内部就是 `source:{kind:'system'}`），
   *     不是「她主动找他说话」，免得他以为是她在找他；
   *   - ~~不往 QQ 推她这轮说的话~~ → **她说的话就发给他**（待办 c5c05bb7：
   *     她想问的那个问题得当场能问出去；她没说就什么都不发，不拿模板补位）；
   *   - 睡着 / 会话正忙就跳过——她下一轮自己会看到结果，不必硬插。
   *
   * 20261110 补：**只叫 QQ 那条会话**（`isOwnerChatSession`）。界面里交的片子
   * 结果在界面里出现，叫醒通道也只开 QQ，不分开就会两边错位。
   *
   * @param {string} text 那轮要她知道的结果（短版）
   * @param {string} [sessionId] 这条片子是哪条会话交的
   */
  const wakeForWatchDone = async (text, sessionId = '') => {
    if (cfg.wakeOnWatchDone === false) return;
    /*
     * 只在 QQ 那条会话里看片才叫醒：界面里交的片子，结果下一轮在界面里出现；
     * 叫醒通道固定叫 QQ，两边会错位（20261110 联调发现）。
     */
    if (!isOwnerChatSession(sessionId)) {
      log.debug?.(`看片结果出来了，但这是在界面会话（${sessionId}）里交的：不叫醒，等下一轮在那边看`);
      return;
    }
    try {
      if (ctx.get?.('xiPersona', false)?.isSleeping?.() === true) {
        log.debug?.('看片结果出来了，但她睡着了：不叫，等她下一轮自己看');
        return;
      }
      const wake = ctx.get?.('xiDialog', false)?.wakePrivate;
      if (!wake?.available?.()) {
        log.debug?.('看片结果出来了，但会话正忙：不插这一轮');
        return;
      }
      const said = await wake.wake(`你刚才交的那条看完了：${String(text ?? '').slice(0, 240)}`, {
        allowTools: true,
        // 这一轮她想说什么就直说，并且会真的发出去（原来是「别跟他说话」）
        maySpeak: true,
      });
      log.debug?.(`看片结果叫醒：${said?.ok ? '她接上了' : said?.reason ?? '没接上'}`);

      /*
       * 她说的话就发给他（20261109 橘子拍板）。
       * 只发她真说了的——没说话就是没说话，不补模板、不替她说。
       * dry-run 下 `xi-onebot` 自己只落盘，不会真推。
       */
      if (said?.ok && said.text) {
        const onebot = ctx.get?.('xiOnebot', false);
        if (ownerQq > 0 && typeof onebot?.sendPrivateMsg === 'function') {
          try {
            await onebot.sendPrivateMsg(ownerQq, [{ type: 'text', data: { text: String(said.text).trim() } }]);
            log.debug?.('看片结果：她那句话已发给他');
          } catch (error) {
            log.warn(`看片结果：她那句话没发出去：${String(error)}`);
          }
        }
      }
    } catch (error) {
      log.warn(`看片结果叫醒失败（不影响看片）：${String(error)}`);
    }
  };

  const textOutput = {
    schema: { type: 'string' },
    render: (/** @type {any} */ _args, /** @type {any} */ value) => [
      { type: 'text', text: String(value) },
    ],
  };

  /** @type {Array<() => void>} */
  const disposers = [];

  /**
   * 摘要用的一次模型调用（只收 text-delta）。
   * @param {Array<{role:string, content:Array<{type:string,text:string}>}>} messages
   * @returns {Promise<string>}
   */
  const callSummaryModel = async (messages) => {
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

  /*
   * 橘子 20261106 裁决 R1：**没装 `dsh-video-storyboard` 就不注册 `video_understand`**。
   * 挂上去她每次点都只会得到「【没看成】找不到包」——宁可不出现，也别给一个假按钮。
   * 装好那个包再重启，这条自然会注册回来。
   */
  if (!findStoryboardEntry()) {
    log.warn('视频域：没装 dsh-video-storyboard，这次不注册 video_understand（装好再重启）');
  } else
  try {
    disposers.push(
      ctx.tools.register({
        name: 'video_understand',
        description:
          '看一个视频并出分镜图：给本地路径或 http(s) 链接，我切镜头、抽帧、拼成几张宫格图，附每格时间码与台词（没配 ASR 时只有画面）。会花图片 token，先想清楚要看哪一段；长片用 from/to 只给一段，maxSheets 限张数。',
        parameters: {
          type: 'object',
          properties: {
            input: { type: 'string', description: '本地视频路径或 http(s) 链接' },
            from: { type: 'number', description: '从第几秒开始（默认从头）' },
            to: { type: 'number', description: '看到第几秒（默认到片尾）' },
            strategy: {
              type: 'string',
              description: '省不省：auto（默认）/ compact / standard / full / skim / brief',
            },
            maxSheets: { type: 'number', description: '最多出几张图（默认 2，长片别一口气几十张）' },
            force: {
              type: 'boolean',
              description: '看过也想重看时设 true；默认看过就跳过（省 token）',
            },
          },
          required: ['input'],
        },
        output: textOutput,
        // 抽帧 + 拼图 + 可能的下载，按分钟算；给足，别让长片被工具超时掐断
        timeoutMs: 180_000,
        async execute(/** @type {any} */ args, /** @type {any} */ exec) {
          const input = String(args?.input ?? '').trim();
          if (!input) return '没给片子，我不知道看什么。';

          /*
           * 这一条是她自己刷到、自己决定看的吗？
           * 判据只有一个：手机域此刻是否正处在「她自己玩」那一段（`playSession.isPlaying`）。
           * 只为区分「她的日子」和「他让她看的」——后面的经历与口味只认前者（用户 20261103）。
           * 手机域没装 / 拿不到状态 → false（宁可少记一次，不替她认领一个喜好）。
           */
          let selfPlayed = false;
          try {
            const phone = ctx.get?.('xiPhone', false);
            const sessionId = String(exec?.agent?.session?.id ?? '');
            selfPlayed = sessionId ? phone?.playSession?.isPlaying?.(sessionId) === true : false;
          } catch {
            selfPlayed = false;
          }

          // 看过的不再看（永久清单）；真想重看时 force=true 放行（旧栈同款）
          if (args?.force !== true) {
            const seen = watched.find(input);
            if (seen) {
              return `这条我看过了（${seen.title || '之前看过'}，${String(seen.at).slice(0, 10)}）。跳过它就行；真想再看一遍，把 force 设成 true。`;
            }
          }

          /** 真正干活的那一段（同步 / 后台共用；opts.brief = 只回短版，别把整份清单塞进每轮上下文） */
          const watchOnce = async (/** @type {{brief?: boolean}} */ opts = {}) => {
          const maxSheets = Number(args?.maxSheets ?? 2) || 2;
          const line = `【开始看】${input}${Number.isFinite(args?.from) ? ` 从 ${args.from}s` : ''}${
            Number.isFinite(args?.to) ? ` 到 ${args.to}s` : ''
          }`;

          // U1：和生图共用同一个显存槽（她一边看片一边画图时会排队，不抢卡）
          const gpuLock = ctx.get?.('xiGpuLock', false);
          const runBoard = () =>
            runStoryboardOnce({
              input,
              ...(Number.isFinite(args?.from) ? { from: Number(args.from) } : {}),
              ...(Number.isFinite(args?.to) ? { to: Number(args.to) } : {}),
              ...(args?.strategy ? { strategy: String(args.strategy) } : {}),
              maxSheets: Math.max(1, Math.min(12, maxSheets)),
              outDir,
              logger: log,
            });
          const result = gpuLock?.withSlot ? await gpuLock.withSlot('video', runBoard) : await runBoard();

          if (!result.ok) {
            return [line, `【没看成】${result.error ?? '不知道为啥'}`, '图没出来，别跟他说看完了。'].join('\n');
          }

          // 成功才记「看过」——没看成不能记，否则下次真看不了
          const videoTitle = String(result.title || result.info?.title || '');
          await watched.add(input, videoTitle);

          /*
           * 这些字从哪来（20261109）：那个包的四级取字顺序是
           * 外部转写 → 站点 CC 字幕 → 内嵌字幕轨 → 本地 ASR。
           * 它负责取，我们负责让她知道「这段字是抄的还是听的」——摘要和清单里都标出来。
           */
          const note = describeTranscript({
            transcript: result.transcript ?? null,
            window: result.window ?? null,
            cells: result.textCells ?? [],
          });

          /*
           * 摘要（D7）：材料是清单 + 转写 + 标题，用文本模型说「讲了什么」。
           * 关掉（summaryEnabled=false）就只给清单，省一次调用。
           */
          let summaryBlock = '';
          let summaryDigest = '';
          let summaryTopics = [];
          if (cfg.summaryEnabled !== false) {
            const sum = await summarize({
              facts: {
                title: String(result.title || input),
                transcript: String(result.transcriptText || ''),
                transcriptSource: note.label,
                frameDescriptions: result.manifest ? [result.manifest] : [],
              },
              callModel: callSummaryModel,
              limits: { summaryMaxChars: 800, transcriptMaxChars: 12_000, descMaxChars: 4_000 },
              logger: log,
            });
            if (sum.ok) {
              log.debug(`视频摘要：${sum.digest.slice(0, 40)}（关键点 ${sum.keyPoints.length} 条）`);
              summaryDigest = sum.digest;
              // Y3：摘要随手存一份，之后 video_summary 才取得到（旧栈是 VideoStore 干这事）
              try {
                await watched.saveSummary(input, {
                  digest: sum.digest,
                  keyPoints: sum.keyPoints,
                  recommend: sum.recommend,
                  topics: sum.topics,
                });
              } catch (error) {
                log.warn(`摘要没存下来：${String(error)}`);
              }
              summaryTopics = sum.topics;
              summaryBlock = [
                '',
                '【讲了什么】',
                sum.digest,
                ...(sum.keyPoints.length > 0
                  ? ['【关键点】', ...sum.keyPoints.map((item) => `- ${item}`)]
                  : []),
                ...(sum.recommend ? [`【一句话推荐】${sum.recommend}`] : []),
              ].join('\n');
            } else {
              log.warn(`视频摘要没出来：${String(/** @type {any} */ (sum).reason ?? '不知道为啥')}`);
              summaryBlock = `\n\n（摘要没出来：${String(/** @type {any} */ (sum).reason ?? '不知道为啥')}）`;
            }
          }

          /*
           * 情绪（E5，旧栈同款）：看完一条，心情要有波动——「看视频零影响」是旧文档点名的坑。
           * 旧栈先让 Laya 打分（±2），新栈没接 Laya，先用正负词兜底给 ±1。
           * 不分「她挑的还是他让看的」：看了就是看了，心情是她自己的。
           * 服务没接上 / 打 0 分 → 整段跳过，绝不影响这次看片。
           */
          if (summaryDigest) {
            const score = scoreVideoMood(summaryDigest);
            if (score !== 0) {
              try {
                ctx.get?.('xiPersona', false)?.emitImpact?.(score, `看了条视频：${summaryDigest.slice(0, 40)}`);
                log.debug(`看片情绪：${score > 0 ? '+' : ''}${score}（${summaryDigest.slice(0, 20)}）`);
              } catch (error) {
                log.warn(`看片情绪没发出去：${String(error)}`);
              }
            }
          }

          /*
           * 经历 + 口味信号（D6 剩余）：记「看过《X》」这条流水，把摘要的 topics 喂给喜好档案。
           * 只记流水、不写读后感；服务没接上就跳过，绝不影响这次看片的结果。
           */
          if (cfg.rememberWatch !== false) {
            /*
             * 20261103 补：经历层还没起来时，她看过的视频先攒着，等接上再补写。
             * 以前服务没接上就直接跳过——她看完一部片，经历里一条都没有，而且没人知道丢了。
             */
            const memory = ctx.get?.('xiMemory', false);
            const canWrite = typeof memory?.noteExperience === 'function';
            if (canWrite) flushPendingWatch(pendingWatchExperiences, memory, log);
            applyWatchSignals(
              {
                memory: canWrite
                  ? memory
                  : {
                      noteExperience: (entry) => {
                        pendingWatchExperiences.push(entry);
                        log.debug?.('经历层还没接上，先攒着这次看片');
                        return null;
                      },
                    },
                preferences: ctx.get?.('xiPreferences', false),
              },
              {
                title: videoTitle || String(result.title || input),
                digest: summaryDigest,
                topics: summaryTopics,
                input,
                minutes: Number(result.duration ?? 0) / 60,
                /*
                 * 这一条是不是她自己挑的：手机域正处在「她自己玩」那段里 → true。
                 * 他贴链接让她看的 → false：只记「看过」，不记经历、不动喜好。
                 * 手机域没装 / 不在玩 → 一律 false（宁可少记，不替她认领喜好）。
                 */
                selfPlayed,
              },
              log,
            );
          }

          const head = [
            line,
            `【看完了】用时 ${result.seconds}s，出了 ${result.files.filter((f) => f.endsWith('.png')).length} 张图`,
            note.line,
            ...(result.files.length ? [`图在这里：`, ...result.files.map((f) => `  ${f}`)] : []),
          ].join('\n');

          const body = result.manifest
            ? `\n\n【清单】\n${result.manifest.slice(0, 4000)}`
            : '\n\n（这次没生成清单）';

          const full = `${head}${summaryBlock}${body}\n\n${WATCH_NOTE_HINT}\n\n（要不要跟他说、怎么说，你自己定；图在本地，发不发也你定。）`;
          if (opts.brief !== true) return full;
          // 后台模式只用短版：标题 + 讲了什么 + 图在哪，够她接着聊
          return `《${videoTitle || String(result.title || input)}》看完了：${
            summaryDigest || '（摘要没出来，只有画面清单）'
          }｜图 ${result.files.length} 张在 ${outDir}`;
          };

          /*
           * 走哪条路：
           *   同步（cfg.background = false）——老样子，最长 180s，测的时候用这条；
           *   后台（默认）——先回「在看了」，她接着刷；跑完落到 jobs，下一轮由 xi:video 带给她。
           */
          if (cfg.background === false) return watchOnce({ brief: false });

          if (!jobs.start(input)) {
            return jobs.has(input)
              ? `【在看了】${input} —— 这条还在跑，别重复提交。`
              : '手上还有没看完的，等前面那条出来再看这条。';
          }
          /*
           * 哪条会话交的：结果只回给它，别让界面会话把 QQ 那边的结果抢走
           * （`xi:video` 段在 QQ 私聊和 UI 会话都会渲染，jobs 是全局单例）。
           */
          const ownerSession = String(exec?.agent?.session?.id ?? '');
          void watchOnce({ brief: true })
            .then((text) => {
              jobs.finish(input, text, ownerSession);
              // 结果一到就叫她一次（system 通知）；睡着 / 忙就跳过
              void wakeForWatchDone(text, ownerSession);
            })
            .catch((error) => {
              log.warn(`后台看片失败：${String(error)}`);
              const failed = `【没看成】${input}：${String(error)}`;
              jobs.finish(input, failed, ownerSession);
              void wakeForWatchDone(failed, ownerSession);
            });
          return `【在看了】${input}\n切镜头、抽帧、拼图在后台跑，好了我下回接着看的时候能看到。你先接着刷，不用等我。`;
        },
      }),
    );
  } catch (error) {
    log.warn(`video_understand 注册失败：${String(error)}`);
  }

  /*
   * 剪视频（Y3）：旧栈 `clip_edit` 等价搬迁，默认关。
   * 本地 ffmpeg `-c copy`，零转码零 token；只认 trim / concat 两种操作（白名单，不做自由参数）。
   * 权限门跟着 GUARDED_TOOL_NAMES 走——群里、别人私聊一律拒。
   */
  if (cfg.clipEditEnabled === true || process.env.CLIP_EDIT_ENABLED === 'true') {
    const clipDirRaw = String(cfg.clipEditDir ?? '').trim() || String(process.env.CLIP_EDIT_DIR ?? '').trim();
    const editor = createClipEditor({
      ffmpegPath: String(cfg.clipEditFfmpeg ?? '').trim() || String(process.env.FFMPEG_PATH ?? '').trim(),
      outputDir: clipDirRaw ? path.resolve(clipDirRaw) : path.join(dataRoot, 'videos'),
      timeoutMs: Number(cfg.clipEditTimeoutMs) || 120_000,
      maxBytes: (Number(cfg.clipEditMaxBytesMb) || 300) * 1024 * 1024,
      maxDurationSec: Number(cfg.clipEditMaxDurationSec) || 60,
      maxPieces: Number(cfg.clipEditMaxPieces) || 8,
      logger: log,
    });
    try {
      disposers.push(
        ctx.tools.register({
          name: 'clip_edit',
          description:
            '剪视频：从本地素材里截取一段（trim），或把多段素材拼成一条（concat）。本地 ffmpeg 执行，不联网、不花钱。她录屏 / 下载的素材可以直接用；输出到 data/videos/ 目录，不会动源文件。',
          parameters: {
            type: 'object',
            properties: {
              operation: {
                type: 'string',
                enum: ['trim', 'concat'],
                description: 'trim=截取一段；concat=多段合并',
              },
              source: { type: 'string', description: '素材的本地路径（trim 用）' },
              start: { type: 'number', description: '从第几秒开始截（trim 用，默认 0）' },
              duration: { type: 'number', description: '截多长（秒）（trim 用）' },
              pieces: {
                type: 'array',
                items: { type: 'string' },
                description: '要合并的本地路径列表（concat 用，按顺序拼）',
              },
              outputName: { type: 'string', description: '输出文件名（不含扩展名），不填按时间自动生成' },
            },
            required: ['operation'],
            additionalProperties: false,
          },
          output: textOutput,
          timeoutMs: 150_000,
          async execute(/** @type {any} */ args) {
            const operation = String(args?.operation ?? '').trim();
            const source = String(args?.source ?? '');
            if (source.length > 300) return '路径太长了（最多 300 字）。';

            if (operation === 'trim') {
              return editor.trim({
                source,
                start: Number(args?.start ?? 0),
                duration: Number(args?.duration ?? 0),
                outputName: String(args?.outputName ?? ''),
              });
            }
            if (operation === 'concat') {
              const pieces = (Array.isArray(args?.pieces) ? args.pieces : []).map((item) => String(item ?? ''));
              if (pieces.length > 16) return '一次最多 16 段，分两次合吧。';
              if (pieces.some((item) => item.length > 300)) return '有条路径太长了（最多 300 字）。';
              return editor.concat({ pieces, outputName: String(args?.outputName ?? '') });
            }
            return '这个操作现在还不支持（只认 trim / concat）。';
          },
        }),
      );
    } catch (error) {
      log.warn(`clip_edit 注册失败：${String(error)}`);
    }
  } else {
    log.debug('剪视频没开（clipEditEnabled=false）');
  }

  /*
   * 已经看过的视频摘要（Y3）：旧栈 `video_summary` 等价搬迁。
   * 摘要不再只是这一轮说完就扔——看完就挂到 watched.json 的对应条目上，
   * 他过一会儿再问「刚才那视频具体说了啥」，照样取得到。
   */
  try {
    disposers.push(
      ctx.tools.register({
        name: 'video_summary',
        description:
          '查看已经看过的视频摘要（讲了什么 + 关键点）。他问「刚才那视频具体说了啥」时用；按摘要和关键点回答，别只重复标题。摘要写着只能看个大概就如实说，别编。',
        parameters: {
          type: 'object',
          properties: {
            videoId: {
              type: 'string',
              description: '看过的哪一条：BV 号 / 链接 / 标题里的一段字；不传就取最近看完的一条',
            },
          },
          additionalProperties: false,
        },
        output: textOutput,
        async execute(/** @type {any} */ args) {
          const id = String(args?.videoId ?? '').trim();
          const hit = watched.findSummary(id);
          if (!hit) {
            return id
              ? `没找到「${id}」的摘要——可能没看过，或者看的时候摘要没出来。`
              : '手上还没有看过的视频摘要：先看一条再来问。';
          }
          const sum = hit.summary ?? { digest: '', keyPoints: [], topics: [], at: '' };
          return [
            `《${hit.title || hit.link || hit.key}》`,
            ...(sum.digest ? [`【讲了什么】${sum.digest}`] : []),
            ...(sum.keyPoints.length > 0 ? ['【关键点】', ...sum.keyPoints.map((item) => `- ${item}`)] : []),
            ...(sum.recommend ? [`【一句话推荐】${sum.recommend}`] : []),
            hit.at ? `（看于 ${String(hit.at).slice(0, 10)}）` : '',
          ]
            .filter(Boolean)
            .join('\n');
        },
      }),
    );
  } catch (error) {
    log.warn(`video_summary 注册失败：${String(error)}`);
  }
  /* ── 追更进度（旧栈 note_episode / watch_progress） ──────────────── */
  try {
    disposers.push(
      ctx.tools.register({
        name: 'note_episode',
        description:
          '记一笔追更进度：看完了某部剧 / 番的第几集、这集讲了什么。下次接着看能想起剧情（看到第几集 + 讲了什么 + 有谁），不用从头捋。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '剧名 / 番名，比如「葬送的芙莉莲」' },
            episode: { type: 'number', description: '看到第几集' },
            plot: { type: 'string', description: '这集讲了什么（一句话剧情）' },
            characters: { type: 'string', description: '关键人物 / 情节，拿不准就不填' },
          },
          required: ['title', 'episode', 'plot'],
        },
        output: textOutput,
        async execute(/** @type {any} */ args) {
          const title = String(args?.title ?? '').trim();
          if (!title) return '没给剧名，我记不下来。';
          const episode = Math.max(1, Math.round(Number(args?.episode) || 1));
          await progress.upsert(title, episode, String(args?.plot ?? ''), String(args?.characters ?? ''));
          return `记下了：你在追《${title}》，看到第 ${episode} 集。下次接着看能想起来剧情。`;
        },
      }),
    );
  } catch (error) {
    log.warn(`note_episode 注册失败：${String(error)}`);
  }

  try {
    disposers.push(
      ctx.tools.register({
        name: 'watch_progress',
        description:
          '查追更进度：某部剧追到第几集了、剧情是什么。想不起「上次看到哪 / 讲到哪 / 有谁」时用；不填剧名就列出所有在追的。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '剧名；不填就列出所有在追的' },
          },
        },
        output: textOutput,
        async execute(/** @type {any} */ args) {
          const title = String(args?.title ?? '').trim();
          if (title) {
            const item = progress.get(title);
            if (!item) return `没在追《${title}》。`;
            return `《${item.title}》看到第 ${item.episode} 集：${item.plot}${
              item.characters ? `（${item.characters}）` : ''
            }`;
          }
          const list = progress.list();
          if (list.length === 0) return '现在没有在追的剧。';
          return list.map((item) => `- 《${item.title}》第 ${item.episode} 集：${item.plot}`).join('\n');
        },
      }),
    );
  } catch (error) {
    log.warn(`watch_progress 注册失败：${String(error)}`);
  }

  /*
   * ── 浏览器刷 B 站（最小闭环）────────────────────────────────────────
   *
   * 刷视频从手机模拟器搬到浏览器（橘子 20261106 定）：手机上要开 MuMu、等加载、读界面树、
   * 滑屏、再用剪贴板接力传链接；浏览器的标题和链接直接从 DOM 来。
   *
   * 这一层只管「挑」：开首页 → 读一屏 → 往下翻 → 点开一条并把 URL 递出去；
   * **看懂还是 video_understand**（抽帧 + 字幕/ASR），网页里不真播视频。
   * 点赞 / 投币 / 评论是下一批，这一批不做。
   */
  const bili = { tabId: '', videoTabId: '', items: [] };

  /** 浏览器通道（xi-pc 的 browserEnabled 关着就没有） */
  const browserOf = () => ctx.get?.('xiPc', false)?.browser ?? null;

  /** 读当前这一屏的视频清单 */
  const readFeed = async (browser, tabId) => {
    /*
     * 用 extractCards（整张卡片）：信息流里 `<a>` 的文字常常只有「8.6万 554 06:23」，
     * 标题在卡片另一行；页头那几十条导航链接也会把 extractLinks 的名额吃光。
     */
    const cards = await browser.extractCards(tabId, '.bili-video-card', {
      linkSelector: 'a[href*="/video/BV"]',
      limit: 40,
    });
    return parseCards(cards);
  };

  try {
    disposers.push(
      ctx.tools.register({
        name: 'video_browse',
        description:
          '在浏览器里刷 B 站（不播视频，只看标题和链接）：home 打开首页读一屏、next 往下翻一屏、list 再读一遍这屏、pick 点开某一条并把链接给你（接着交给 video_understand 去看懂）。想刷视频先用它，别用手机。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['home', 'list', 'next', 'pick'],
              description: '要做什么（默认 home）',
            },
            pick: {
              oneOf: [{ type: 'number' }, { type: 'string', minLength: 1 }],
              description: 'pick 哪一条：序号（从 1 开始）或标题里的一段字',
            },
          },
          required: ['action'],
          additionalProperties: false,
        },
        output: textOutput,
        timeoutMs: 120_000,
        async execute(/** @type {any} */ args) {
          const browser = browserOf();
          if (!browser) return '浏览器通道没开（xi-pc 的 browserEnabled 关着），我刷不了网页。';

          const action = String(args?.action ?? 'home');

          try {
            if (action === 'pick') {
              const item = pickItem(bili.items, args?.pick);
              if (!item) {
                return bili.items.length === 0
                  ? '手上还没有这一屏的清单：先 action=home 读一屏。'
                  : `这一屏里没找到「${args?.pick}」。序号是 1 到 ${bili.items.length}，或者给标题里的一段字。`;
              }

              // 只留一个视频标签：上一条看完就关掉，别把标签页堆成山
              if (bili.videoTabId) {
                await browser.close(bili.videoTabId).catch(() => undefined);
                bili.videoTabId = '';
              }
              const page = await browser.open(item.url);
              bili.videoTabId = page.tabId;
              return [
                `点开《${item.title}》`,
                page.url,
                '想看这条就把它交给 video_understand（input 直接填这个链接）；不想看就回来接着挑。',
              ].join('\n');
            }

            if (action === 'home') {
              if (bili.tabId) {
                await browser.close(bili.tabId).catch(() => undefined);
                bili.tabId = '';
              }
              const page = await browser.open(BILI_HOME);
              bili.tabId = page.tabId;
            } else if (!bili.tabId) {
              return '还没打开 B 站：先 action=home。';
            }

            if (action === 'next') {
              const scrolled = await browser.scroll(bili.tabId, 'down', 900);
              if (scrolled.moved === 0) {
                return scrolled.atBottom
                  ? '这一页到底了：换 action=home 重开一屏，或者去搜索页看看别的。'
                  : '没翻动：页面可能还在加载，等一会儿再 next；或者先 action=home 重开。';
              }
            }

            const items = await readFeed(browser, bili.tabId);
            bili.items = items;
            if (items.length === 0) {
              return '这一屏没读到视频链接：可能页面还在加载（等一会儿再 list），或者被 B 站拦了（那就先停手）。';
            }

            const verb = action === 'next' ? '往下翻了一屏' : '打开 B 站首页了';
            return [
              `${verb}。这一屏 ${items.length} 条：`,
              formatFeedList(items),
              '想看哪条就说第几个（或标题里一段字）；往下翻用 action=next。',
            ].join('\n');
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            log.warn(`[video_browse] ${message}`);
            return `网页那边没配合：${message}。可以先 action=home 重来一次；还不行就先别刷了。`;
          }
        },
      }),
    );
  } catch (error) {
    log.warn(`video_browse 注册失败：${String(error)}`);
  }

  /* ── 给 xi-context 用：每轮注入「你在追的」 ───────────────────────── */
  /*
   * 同一轮里 systemPrompt 可能渲染不止一次（计数 / 重试 / 压缩）。
   * `takeDone` 是「取走即清」，第二次渲染就空了——她刚看完那段会凭空消失。
   * 5 秒内同一会话再来一次，直接返回上一次的文本。
   */
  let lastHint = { at: 0, sessionId: '', text: '' };

  try {
    ctx.provide?.('xiVideo', {
      progress,
      watched,
      /** 同步摘要（systemPrompt 的 text 不能 await）；`sessionId` 用来只取本会话的结果 */
      renderHint: (/** @type {string} */ sessionId = '') => {
        try {
          const stamp = Date.now();
          if (lastHint.text && lastHint.sessionId === sessionId && stamp - lastHint.at < 5_000) {
            return lastHint.text;
          }
          const parts = [];
          // 先说她刚看完的（后台跑完的），再说在追的剧——「刚发生的事」排在前面
          const doneHint = formatWatchHint(jobs.takeDone(sessionId), { maxChars: 700 });
          if (doneHint) {
            parts.push(doneHint);
            /*
             * 刚看完那一轮才提「要不要留两句手账」（待办 c5c05bb7）。
             * 不是每轮常驻：写完就没了，不提醒她「还欠一篇」。
             */
            parts.push(WATCH_NOTE_HINT);
          } else {
            /*
             * 上一轮是系统叫醒的，她那一轮说的话发不出去（11-06 定）。
             * 所以「刚看过」在他下一轮里再提一次（只提一次，不远不近），
             * 她想问的那个问题才有地方落地（待办 c5c05bb7 的 ②）。
             */
            const recentHint = formatWatchHint(jobs.takeRecentOnce(sessionId), { maxChars: 300, maxItems: 1 });
            if (recentHint) {
              parts.push(`${recentHint}\n（有没弄明白的，等他来找你聊的时候问一句就行；不着急。）`);
            }
          }
          /*
           * 手上还有在跑的那条：先别翻下一条、别互动（橘子 20261106 定的流程）。
           * 结果下一轮才到，所以这句只在「跑着 / 还没取走」时出现，不常驻。
           */
          const running = jobs.size();
          if (running > 0) {
            parts.push(`【手上还有 ${running} 条没看完】先别翻下一条，也别评论——讲什么都不知道就评论，等于瞎说。等结果回来再接着挑。`);
          }
          const hint = progress.renderRecent(2);
          if (hint) parts.push(`【视频】\n${hint}`);
          const text = parts.join('\n\n');
          lastHint = { at: stamp, sessionId, text };
          return text;
        } catch {
          return '';
        }
      },
    });
  } catch (error) {
    log.warn(`provide('xiVideo') 失败：${String(error)}`);
  }

  log.info(`视频域已就绪：看片（video_understand）+ 追更（note_episode / watch_progress）`);

  ctx.on?.('dispose', () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        /* 忽略 */
      }
    }
  });
}