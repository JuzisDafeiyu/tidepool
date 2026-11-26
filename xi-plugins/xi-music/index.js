// @ts-check
/**
 * xi-music —— 知道他在听什么、能接一句歌词、能执行一次指令
 * （等价搬自旧栈 `src/music/`）
 *
 * 两条准则写进工具描述里：
 *   1. 只在他问起、或话里提到歌的时候才说，不当电台 DJ；
 *   2. 切歌一次一条，他不说就不动。
 *
 * 群聊不给：音乐是私事（旧栈 `currentTurn().isGroup` 同款）。
 */
import path from 'node:path';
import z from '@deepseek-ai/schemastery';
import { createMusicService, formatClock, parseLrc, parseNowPlaying } from './lib/service.js';

export const name = 'xi-music';

export const Config = z.object({
  enabled: z.boolean().default(process.env.MUSIC_ENABLED !== 'false').description('音乐总开关'),
  scriptDir: z
    .string()
    .default(process.env.MUSIC_SCRIPT_DIR || 'scripts/media')
    .description('放着 now-playing.ps1 / media-control.ps1 的目录（相对仓库根）'),
  timeoutMs: z.number().default(Number(process.env.MUSIC_TIMEOUT_MS ?? 2_500)).description('调 PowerShell 的超时（毫秒）'),
  cacheMs: z.number().default(Number(process.env.MUSIC_CACHE_MS ?? 8_000)).description('播放信息缓存多久（同一轮复用）'),
  lyricsEnabled: z
    .boolean()
    .default(process.env.MUSIC_LYRICS_ENABLED !== 'false')
    .description('要不要去网易云拿一句歌词（拿不到就说拿不到，不编）'),
  controlEnabled: z
    .boolean()
    .default(process.env.MUSIC_CONTROL_ENABLED !== 'false')
    .description('允许她切歌 / 暂停'),
  controlLimitPerMinute: z
    .number()
    .default(Number(process.env.MUSIC_CONTROL_LIMIT_PER_MINUTE ?? 5))
    .description('一分钟最多切几次'),
});

export const inject = ['tools', 'xiCore'];

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const core = ctx.xiCore ?? ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (/** @type {string} */ t) => ctx.logger?.info?.(`[xi-music] ${t}`),
    warn: (/** @type {string} */ t) => ctx.logger?.warn?.(`[xi-music] ${t}`),
    debug: () => {},
  };

  const cfg = {
    enabled: true,
    scriptDir: 'scripts/media',
    timeoutMs: 2500,
    cacheMs: 8000,
    lyricsEnabled: true,
    controlEnabled: true,
    controlLimitPerMinute: 5,
    ...(config ?? {}),
  };

  if (cfg.enabled === false) {
    log.info('音乐没开（MUSIC_ENABLED=false）——不注册工具');
    return;
  }

  const repoRoot = String(core?.paths?.repoRoot ?? process.cwd());
  const scriptDir = path.isAbsolute(String(cfg.scriptDir))
    ? String(cfg.scriptDir)
    : path.join(repoRoot, String(cfg.scriptDir));

  const service = createMusicService({
    scriptDir,
    timeoutMs: Math.max(300, Number(cfg.timeoutMs)),
    cacheMs: Math.max(0, Number(cfg.cacheMs)),
    lyricsEnabled: cfg.lyricsEnabled !== false,
    controlEnabled: cfg.controlEnabled !== false,
    controlLimitPerMinute: Math.max(1, Number(cfg.controlLimitPerMinute)),
    logger: log,
  });

  /** 群聊不给（旧栈 guard 同款） */
  const denied = (exec) => {
    const sessionId = String(exec?.agent?.session?.id ?? '');
    const scope = (ctx.get?.('xiMemory', false))?.scopeOfSession?.(sessionId) ?? '';
    if (sessionId.startsWith('group:') || sessionId.startsWith('xi-group-') || scope.startsWith('group')) {
      return '这个不在群里说。';
    }
    return null;
  };

  const textOutput = {
    schema: { type: 'string' },
    render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
  };

  /** @type {Array<() => void>} */
  const disposers = [];

  try {
    disposers.push(
      ctx.tools.register({
        name: 'music_now',
        description:
          '看他现在在听什么歌（歌名/歌手/进度，可能带一句正在唱的歌词）。只有他主动问、或聊到歌的时候才用，不要主动播报。',
        parameters: { type: 'object', properties: {} },
        output: textOutput,
        timeoutMs: 30_000,
        async execute(/** @type {any} */ _args, /** @type {any} */ exec) {
          const stop = denied(exec);
          if (stop) return stop;

          const current = await service.current();
          if (!current) return '你现在没在听歌。';

          const line = await service.currentLyric(current);
          const parts = [
            `《${current.title ?? '（没有标题）'}》`,
            current.artist ? `— ${current.artist}` : '',
            current.playing ? '正在放' : '停着',
            current.position !== undefined && current.duration
              ? `，播到 ${formatClock(current.position)}/${formatClock(current.duration)}`
              : '',
          ].filter(Boolean);

          return `${parts.join('')}${line ? `\n正在唱：「${line}」` : ''}`;
        },
      }),
    );
  } catch (error) {
    log.warn(`music_now 注册失败：${String(error)}`);
  }

  try {
    disposers.push(
      ctx.tools.register({
        name: 'music_control',
        description:
          '控制他的播放器：暂停/继续/上一首/下一首。必须是他明确说了才调用，一次只做一个动作，不要连着切。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['play', 'pause', 'playpause', 'next', 'previous'] },
          },
          required: ['action'],
        },
        output: textOutput,
        timeoutMs: 30_000,
        async execute(/** @type {any} */ args, /** @type {any} */ exec) {
          const stop = denied(exec);
          if (stop) return stop;

          const action = String(args?.action ?? '');
          if (!['play', 'pause', 'playpause', 'next', 'previous'].includes(action)) {
            return '这个动作我不会。';
          }

          const result = await service.control(/** @type {any} */ (action));
          if (!result.ok) return `没切成：${result.error ?? '播放器没响应'}`;

          const word =
            action === 'next'
              ? '切了，下一首'
              : action === 'previous'
                ? '退回上一首了'
                : action === 'pause'
                  ? '暂停了'
                  : action === 'play'
                    ? '接着放了'
                    : '换了个状态';

          return `${word}。`;
        },
      }),
    );
  } catch (error) {
    log.warn(`music_control 注册失败：${String(error)}`);
  }

  ctx.on?.('dispose', () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        /* 忽略 */
      }
    }
  });

  try {
    ctx.provide?.('xiMusic', {
      describe: (withLyric) => service.describe(withLyric === true),
    });
  } catch {
    /* provide 失败不影响工具本身 */
  }

  log.info(`音乐已就绪：music_now / music_control（脚本目录 ${scriptDir}）`);
}

export { formatClock, parseLrc, parseNowPlaying };