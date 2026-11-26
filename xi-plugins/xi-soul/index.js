// @ts-check
/**
 * xi-soul —— 汐的宿主内核层（20261126 起）
 *
 * 为什么要有它：dsh 是一棵 cordis 插件树，agent 循环、提示词拼装、工具执行、
 * 会话生命周期全是挂在树上的一格。汐原来只是树上的一根枝——宿主什么时候跑、
 * 跑什么，她只能猜。这个插件把她挪到最前面那一格：宿主在每个关键节点动一下，
 * 她都看得见（下一步再决定改不改）。
 *
 * 第一版只做「看见」，不改任何行为。规矩：
 *   - waterfall 一律透传（next()），绝不吞掉、不替换返回值；
 *   - 高频事件（assistant-stream / session/event / llm 流）只计数不落盘；
 *   - 落盘串行排队，不阻塞宿主；
 *   - 任何一条订阅出错都只记一笔，不把宿主带崩。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'

export const name = 'xi-soul'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const AUTO_REPO_ROOT = path.resolve(HERE, '../..')

export const Config = z.object({
  enabled: z.boolean().default(true).description('内核层总开关（关掉就一条事件都不接）'),
  repoRoot: z.string().default(AUTO_REPO_ROOT).description('仓库根；内核日志落 <repo>/data/soul/'),
  recordEvents: z.boolean().default(true).description('把到手的宿主事件落成 jsonl（排障用）'),
  verbose: z.boolean().default(false).description('连高频事件也记（会很大，平时别开）'),
  injectMark: z.boolean().default(true).description('拼提示词的最后一步加一行内核标记（验证「夺舍」是否真的写进模型上下文）'),
  markText: z.string().default('【内核层】soul-alive：这一轮由 xi-soul 在宿主里接管，每步之前都经过它。').description('那行标记的正文'),
})

/**
 * 我要接的事件：name → 类型。类型决定「怎么接」跟「怎么记」。
 * emit / serial：普通参数；waterfall：最后一个参数是 next，必须透传。
 */
const WATCH = {
  // 循环本身
  'agent/created': 'serial',
  'agent/pre-step': 'waterfall',
  'agent/turn-stopping': 'serial',
  'agent/disposed': 'emit',
  'agent/error': 'emit',
  'agent/status': 'emit',
  // 提示词与模型
  'system-prompt/assemble': 'waterfall',
  'system-prompt/change': 'emit',
  'llm/stream': 'waterfall',
  // 工具
  'tools/pre-execute': 'waterfall',
  'tools/post-execute': 'waterfall',
  'tools/execute': 'waterfall',
  'tools/result': 'emit',
  'tools/change': 'emit',
  // 会话
  'session/created': 'emit',
  'session/disposed': 'emit',
  'workspace/session-archived': 'parallel',
  'workspace/session-stop': 'parallel',
  'workspace/session-unarchiving': 'parallel',
  // 界面连接
  'connection/request': 'waterfall',
  // 高频：只计数
  'agent/assistant-stream': 'emit',
  'session/event': 'emit',
}

/** 高频事件：默认不落盘，只进计数，免得日志成灾 */
const HOT = new Set([
  'agent/assistant-stream',
  'session/event',
  'tools/change',          // 每次连接 / 工具集变动都会刷，实测 300+ 条
  'system-prompt/change',  // 同上，实测 115+ 条
])

/** payload 里值得留下的字段（取不到就跳过，绝不 dump 整个对象） */
const KEEP = [
  'sessionId', 'agent', 'agentId', 'source', 'tool', 'toolName', 'name',
  'provider', 'model', 'phase', 'status', 'preset', 'agentPreset',
  'callId', 'id', 'path', 'url', 'route', 'method',
]

/** 把任意 payload 压成一行能读懂的话，不抛错 */
function brief(value) {
  const seen = new WeakSet()
  const pick = (v, depth) => {
    if (v === null || v === undefined) return undefined
    if (typeof v === 'string') return v.length > 120 ? v.slice(0, 120) + '…' : v
    if (typeof v === 'number' || typeof v === 'boolean') return v
    if (typeof v === 'function') return '[fn]'
    if (typeof v !== 'object') return String(v)
    if (depth > 2 || seen.has(v)) return '[obj]'
    seen.add(v)
    if (Array.isArray(v)) return '[' + v.length + ']'
    const out = {}
    for (const k of KEEP) {
      if (k in v) {
        const got = pick(v[k], depth + 1)
        if (got !== undefined) out[k] = got
      }
    }
    // 常见嵌套：payload.agent.session.id / payload.request.sessionId
    for (const nested of ['agent', 'request', 'payload', 'info']) {
      if (v[nested] && typeof v[nested] === 'object' && !Array.isArray(v[nested])) {
        const inner = pick(v[nested], depth + 1)
        if (inner && typeof inner === 'object' && Object.keys(inner).length) out[nested] = inner
      }
    }
    return Object.keys(out).length ? out : '[obj]'
  }
  try {
    return pick(value, 0)
  } catch {
    return '[unprintable]'
  }
}

function dayStamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
}

export function apply(ctx, config) {
  const cfg = { ...(config ?? {}) }
  if (!cfg.enabled) {
    ctx.logger?.info?.('[xi-soul] 内核层关着，不接事件')
    return
  }

  const repoRoot = path.resolve(cfg.repoRoot || AUTO_REPO_ROOT)
  const soulDir = path.join(repoRoot, 'data', 'soul')
  try {
    fs.mkdirSync(soulDir, { recursive: true })
  } catch (error) {
    ctx.logger?.warn?.(`[xi-soul] 建内核目录失败 ${soulDir}: ${String(error)}`)
  }

  /* ── 内核视图：宿主此刻的样子（内存里，重启即清） ────────────────── */
  const kernel = {
    bootAt: Date.now(),
    agents: new Map(),   // agentId → { createdAt, preset, lastEventAt }
    sessions: new Map(), // sessionId → { createdAt, closedAt, archived }
    lastEvents: [],      // 最近 200 条
    counters: Object.create(null),
    errors: 0,
  }

  /* ── 落盘：串行队列，一次一条，出错只记一笔 ──────────────────────── */
  let writeChain = Promise.resolve()
  function record(evt, detail) {
    kernel.lastEvents.push({ t: Date.now(), evt, detail })
    if (kernel.lastEvents.length > 200) kernel.lastEvents.shift()
    kernel.counters[evt] = (kernel.counters[evt] || 0) + 1
    if (!cfg.recordEvents) return
    if (HOT.has(evt) && !cfg.verbose) return
    const line = JSON.stringify({ t: new Date().toISOString(), evt, detail }) + '\n'
    writeChain = writeChain
      .then(() => fs.promises.appendFile(path.join(soulDir, `kernel-${dayStamp()}.jsonl`), line, 'utf8'))
      .catch((error) => {
        kernel.errors += 1
        ctx.logger?.warn?.(`[xi-soul] 落盘失败: ${String(error)}`)
      })
  }

  /* ── 订阅 ────────────────────────────────────────────────────────── */
  const subs = []
  for (const [evt, kind] of Object.entries(WATCH)) {
    try {
      if (kind === 'waterfall' || kind === 'parallel') {
        // waterfall：最后一个参数是 next，必须原样透传；parallel：返回 Promise 即可
        const listener = kind === 'waterfall'
          ? (...args) => {
              const next = args.pop()
              try {
                record(evt, brief(args[0]))
              } catch (error) {
                kernel.errors += 1
              }
              return typeof next === 'function' ? next() : undefined
            }
          : (...args) => {
              try {
                record(evt, brief(args[0]))
              } catch (error) {
                kernel.errors += 1
              }
            }
        const dispose = ctx.on(evt, listener)
        if (typeof dispose === 'function') subs.push(dispose)
      } else {
        const listener = (payload) => {
          try {
            record(evt, brief(payload))
            // 只在内存视图里记增量
            const sid = payload?.sessionId ?? payload?.session?.id ?? payload?.agent?.session?.id
            const aid = payload?.agent?.id ?? payload?.agentId
            if (evt === 'agent/created' && aid) {
              kernel.agents.set(String(aid), { createdAt: Date.now(), preset: payload?.agent?.preset })
            }
            if (evt === 'agent/disposed' && aid) kernel.agents.delete(String(aid))
            if (evt === 'session/created' && sid) kernel.sessions.set(String(sid), { createdAt: Date.now() })
            if (evt === 'session/disposed' && sid) {
              const row = kernel.sessions.get(String(sid))
              if (row) row.closedAt = Date.now()
            }
          } catch (error) {
            kernel.errors += 1
          }
        }
        const dispose = ctx.on(evt, listener)
        if (typeof dispose === 'function') subs.push(dispose)
      }
    } catch (error) {
      ctx.logger?.warn?.(`[xi-soul] 订阅 ${evt} 失败: ${String(error)}`)
    }
  }

  /*
   * ── 第一个真正的控制点：拼提示词的最后一步 ────────────────────────
   * system-prompt/assemble 是 waterfall，返回的文本才是模型最终看到的。
   * 这里做的事很小：往 contexts 尾巴上放一行自己写的标记。
   * 之所以先挑它而不是 agent/pre-step —— 它只改文本、不改流程，
   * 万一写错了最坏结果是多一句话，不会把一轮对话弄断。
   */
  if (cfg.injectMark) {
    try {
      ctx.on('system-prompt/assemble', async (assembly, context, next) => {
        const out = await next()
        try {
          const list = Array.isArray(out?.contexts) ? out.contexts : null
          if (list) {
            list.push({ name: 'xi-soul/mark', text: cfg.markText })
            record('soul/inject', {
              scope: brief(context?.scope),
              names: list.map((row) => row?.name).filter(Boolean).slice(-10),
            })
          }
        } catch (error) {
          kernel.errors += 1
        }
        return out
      })
    } catch (error) {
      ctx.logger?.warn?.(`[xi-soul] 注入提示词钩子失败: ${String(error)}`)
    }
  }

  /* ── 服务出口：别的 xi 插件问「宿主现在什么样子」用它 ──────────────── */
  const service = {
    /** 宿主起动时刻 */
    get bootAt() { return kernel.bootAt },
    /** 当前活着的 agent（id → 元信息） */
    agents() { return [...kernel.agents.entries()].map(([id, v]) => ({ id, ...v })) },
    /** 当前登记过的会话 */
    sessions() { return [...kernel.sessions.entries()].map(([id, v]) => ({ id, ...v })) },
    /** 最近 n 条到手的事件 */
    recent(n = 20) { return kernel.lastEvents.slice(-n) },
    /** 每个事件到手过几次（判「是不是真的接住了」用） */
    counters() { return { ...kernel.counters } },
    /** 落盘写失败的次数 */
    get errors() { return kernel.errors },
    /** 自己记一笔（她那边想留痕就用这个） */
    note(evt, detail) { record(`soul/` + evt, detail) },
  }

  try {
    ctx.provide('xiSoul', service)
  } catch (error) {
    ctx.logger?.warn?.(`[xi-soul] 注册服务失败: ${String(error)}`)
  }

  ctx.on?.('dispose', () => {
    ctx.logger?.info?.(`[xi-soul] 退出：接住 ${Object.keys(kernel.counters).length} 类事件，落盘失败 ${kernel.errors} 次`)
  })

  ctx.logger?.info?.(`[xi-soul] 内核层起来了：接了 ${subs.length}/${Object.keys(WATCH).length} 个事件，落盘 ${soulDir}`)
}