// @ts-check
/**
 * Host half：提供 /xi/config 的读写端点（GET 读配置，POST 写配置）。
 * 配置读写走 dsh 的 configEditor（写 profile patch + 热重载）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { DATA_KINDS, readData, readKnowledgeFile } from './lib/data.js';
import { writeData } from './lib/write.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const name = 'xi-config-ui';

/** 配置 schema：UI 面板里改 */
export const Config = z.object({
  enabled: z.boolean().default(true).description('配置端点总开关'),
});

export const inject = ['webServer'];

/**
 * 哪些插件归我们管：**所有 xi-\\* 前缀的**（不再硬编码 5 个）。
 * 硬编码的后果：后来加的插件（journal / knowledge / todo / money / …）全都改不了配置。
 */
const isManaged = (id) => typeof id === 'string' && id.startsWith('xi-');

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

/**
 * 把 schemastery 的 `toJSON()`（引用表结构）展开成前端能直接渲染的字段列表。
 *
 * `toJSON()` 长这样（不是树，是**引用表**）：
 *   { uid: 14, refs: { "14": { type:'object', dict:{ enabled: 2 } }, "2": { type:'boolean', meta:{...} } } }
 * 所以要先从 `refs[uid]` 找根，再按 `dict` 里的 refId 逐个取节点。
 *
 * 为什么这么做：面板字段**不再手写**。插件改了 `Config`，面板自动跟上——
 * 不会出现「面板里有但插件不读」的假字段，也不会漏。
 *
 * @param {{uid: number, refs: Record<string, any>}} json
 * @returns {Array<{key: string, type: string, label: string, options?: unknown[], defaultValue?: unknown}>}
 */
export function schemaToFields(json) {
  if (!json || !json.refs) return [];
  const node = (id) => json.refs[String(id)];
  const root = node(json.uid);
  if (!root || root.type !== 'object' || !root.dict) return [];

  const fields = [];
  for (const [key, refId] of Object.entries(root.dict)) {
    const n = node(refId);
    if (!n) continue;
    const meta = n.meta ?? {};

    // union of const → 下拉选项（schemastery 里写枚举的常用写法）
    let options = null;
    if (n.type === 'union' && Array.isArray(n.list)) {
      const vals = n.list.map((id) => node(id)).filter(Boolean);
      if (vals.length && vals.every((v) => v.type === 'const')) {
        options = vals.map((v) => v.value);
      }
    }

    const type =
      options !== null ? 'select' : n.type === 'boolean' ? 'bool' : n.type === 'number' ? 'number' : 'text';

    fields.push({
      key,
      type,
      label: meta.description || key,
      ...(options ? { options } : {}),
      ...(meta.default !== undefined ? { defaultValue: meta.default } : {}),
    });
  }
  return fields;
}

/** 从 loader entry 拿插件真实导出的 Config schema（拿不到就返回 null，前端会退回手写表） */
function fieldsOf(entry) {
  try {
    const schema = entry?.fiber?.runtime?.Config;
    if (!schema || typeof schema.toJSON !== 'function') return null;
    return schemaToFields(schema.toJSON());
  } catch {
    return null;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

export function apply(ctx) {
  const core = ctx.get?.('xiCore', false);
  const log = core?.log ?? {
    info: (t) => ctx.logger?.info?.(`[xi-config-ui] ${t}`),
    warn: (t) => ctx.logger?.warn?.(`[xi-config-ui] ${t}`),
  };

  const editor = ctx.get?.('configEditor', false);
  const dataRoot = core?.paths?.dataRoot ?? path.resolve(HERE, '../..', 'data');

  /** 拿一个可选服务：没装配 / 没启用就返回 null，别让端点整个崩掉 */
  const svcOf = (name) => {
    try {
      return ctx.get?.(name, false) ?? null;
    } catch {
      return null;
    }
  };

  /**
   * 数据端点。
   * GET  = 看得见（知识库 / 日记 / 待办 / 账本 / 能力 / 喜好 …）。
   * POST = 只动两件小事：待办勾掉/删掉、日记订正一行。别的栏一律只读。
   *
   * 写不在这里碰文件：转交给 xi-todo / xi-journal 的 store（唯一权威，副作用一个不落）。
   */
  const dataHandler = async (req, res) => {
    try {
      if (req.method === 'POST') {
        const body = await readBody(req);
        const result = await writeData(String(body?.kind ?? ''), body, {
          todo: svcOf('xiTodo'),
          journal: svcOf('xiJournal'),
        });
        log.info(`面板改了一处：${String(result?.kind ?? '')}/${String(result?.action ?? '')}`);
        json(res, 200, result);
        return;
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      const kind = String(url.searchParams.get('kind') ?? '');

      // 列出支持哪些视图：前端导航直接按这个渲染，加数据源不用改前端
      if (kind === 'list') {
        json(res, 200, { views: DATA_KINDS });
        return;
      }

      // 知识库看单篇全文
      if (kind === 'knowledge' && url.searchParams.get('file')) {
        const data = await readKnowledgeFile(
          dataRoot,
          String(url.searchParams.get('kb') ?? ''),
          String(url.searchParams.get('file') ?? ''),
        );
        json(res, 200, data);
        return;
      }

      const limit = Number(url.searchParams.get('limit') ?? 0) || undefined;
      const data = await readData(kind, { dataRoot, limit });
      json(res, 200, data);
    } catch (error) {
      json(res, 400, { error: String(error?.message ?? error) });
    }
  };

  const handler = async (req, res) => {
    try {
      if (!editor) {
        json(res, 503, { error: 'configEditor 不可用' });
        return;
      }

      if (req.method === 'GET') {
        const configs = editor.configuration().filter((item) => isManaged(item?.entry?.options?.id));
        const plugins = configs.map((item) => ({
          id: item.entry.options.id,
          config: item.entry.options.config ?? {},
          inherited: item.inherited ?? {},
          override: item.override ?? {},
          // 真实字段（从插件自己的 Config 展开）；拿不到就是 null，前端退回手写表
          fields: fieldsOf(item.entry),
        }));
        json(res, 200, { plugins });
        return;
      }

      if (req.method === 'POST') {
        const body = await readBody(req);
        const pluginId = String(body?.id ?? '');
        const config = body?.config;
        if (!isManaged(pluginId) || !config || typeof config !== 'object') {
          json(res, 400, { error: '无效的插件或配置' });
          return;
        }
        const entry = editor.entries().find((item) => item.options.id === pluginId);
        if (!entry) {
          json(res, 404, { error: `找不到插件 ${pluginId}` });
          return;
        }
        await editor.edit(entry, () => config);
        log.info(`已保存 ${pluginId} 的配置`);
        json(res, 200, { ok: true });
        return;
      }

      json(res, 405, { error: '只支持 GET / POST' });
    } catch (error) {
      log.warn(`/xi/config 处理失败：${String(error)}`);
      json(res, 500, { error: String(error?.message ?? error) });
    }
  };

  const disposers = [];
  let disposed = false;

  /**
   * 注册一个路由，撞上 `duplicate` 就**等一会儿再试**。
   *
   * 为什么需要重试：改配置会触发 dsh **热重载** —— 新实例先 mount、旧实例后 dispose，
   * 中间那一小段旧的 `/xi/config` 还占着路由表，`register()` 直接抛
   * `webserver: duplicate exact route "/xi/config"`（20261102 实测日志 14:15:44）。
   *
   * 注意：`register()` 返回的是**函数**（`() => table.delete(path)`），不是对象。
   *
   * 实在拿不到就只记日志——面板用不了，但不会影响别的插件启动。
   */
  const registerRoute = (path, routeHandler, label) => {
    void (async () => {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        if (disposed) return;
        try {
          const dispose = ctx.webServer.register({ kind: 'exact', path, handler: routeHandler });
          disposers.push(dispose);
          log.info(`已注册 ${path} ${label}`);
          return;
        } catch (error) {
          if (!/duplicate/i.test(String(error))) {
            log.warn(`注册 ${path} 失败：${String(error)}`);
            return;
          }
          if (attempt === 5) {
            log.warn(`注册 ${path} 失败：旧路由一直没释放（热重载时序问题，重启 dsh 可恢复）`);
            return;
          }
          // 热重载中：等旧实例 dispose 完再试
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }
    })();
  };

  registerRoute('/xi/config', handler, '配置端点');
  registerRoute('/xi/data', dataHandler, '数据端点（GET 看，POST 只改待办 / 日记同一行）');

  ctx.on?.('dispose', () => {
    disposed = true;
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* 忽略 */
      }
    }
    disposers.length = 0;
  });
}
