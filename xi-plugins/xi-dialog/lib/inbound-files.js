// @ts-check
/**
 * 入站的「文件」消息段（OneBot v11 `type: 'file'`）。
 *
 * 为什么要这个：20261118 橘子往 QQ 发了一个 `新建 文本文档.txt`，她那边**一点反应都没有**——
 * `xi-dialog` 只认 text / image / record，file 段被整个跳过，所以她只是"没收到"，
 * 而不是"收到了装作读不到"。这条把文件落到 `data/inbox`，再在那一轮里告诉她路径，
 * 她用 `doc_read` / `pdf_read` 就能读。
 *
 * 口径：
 * - 拿不到直链 / 下载失败都只记 note，**不炸整轮**（跟图片同一套）。
 * - 文件名做白名单清洗，绝不拿 QQ 给的名字直接拼路径。
 * - 上限按配置（默认 20MB），超了不落盘、只告诉她"太大了"。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SAFE_NAME = /[^\w.\-\u4e00-\u9fa5]+/g;

/** 把 QQ 给的文件名洗成能落盘的样子（保留中英文 / 数字 / 点 / 横线） */
function safeName(raw, fallback) {
  const base = path.basename(String(raw ?? '').trim()) || fallback;
  const cleaned = base.replace(SAFE_NAME, '_').replace(/^\.+/, '').slice(0, 80);
  return cleaned || fallback;
}

/**
 * @param {any[]} segments OneBot 消息段
 * @param {{dir:string, maxBytes?:number, timeoutMs?:number, logger?:any, fetchFn?:typeof fetch}} options
 * @returns {Promise<{ saved: Array<{name:string, path:string, size:number, source:string}>, notes: string[] }>}
 */
export async function admitInboundFiles(segments, options) {
  const list = Array.isArray(segments) ? segments : [];
  const files = list.filter((segment) => String(segment?.type ?? '') === 'file');
  const saved = [];
  const notes = [];
  if (files.length === 0) return { saved, notes };

  const dir = String(options?.dir ?? '').trim();
  if (!dir) {
    notes.push('没有 inbox 目录可用');
    return { saved, notes };
  }
  const maxBytes = Number(options?.maxBytes ?? 20 * 1024 * 1024) || 20 * 1024 * 1024;
  const timeoutMs = Number(options?.timeoutMs ?? 15_000) || 15_000;
  const doFetch = options?.fetchFn ?? fetch;

  await mkdir(dir, { recursive: true }).catch(() => undefined);

  for (const segment of files) {
    const data = segment?.data ?? {};
    const rawName = data.file_name ?? data.name ?? data.file ?? '';
    const name = safeName(rawName, `qq-file-${Date.now()}.bin`);
    const url = String(data.url ?? data.file_url ?? '').trim();
    const declared = Number(data.file_size ?? data.size ?? 0) || 0;

    if (declared > maxBytes) {
      notes.push(`${name} 太大（${Math.round(declared / 1024 / 1024)}MB），没落盘`);
      continue;
    }
    if (!/^https?:\/\//i.test(url)) {
      // OneBot v11 的 file 段不一定带直链；没有就如实说，别猜内容
      notes.push(`${name} 没有直链（file_id=${String(data.file_id ?? '无')}），拿不到内容`);
      continue;
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const response = await doFetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (!response.ok) {
        notes.push(`${name} 下载失败（HTTP ${response.status}）`);
        continue;
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > maxBytes) {
        notes.push(`${name} 太大（${Math.round(buffer.length / 1024 / 1024)}MB），没落盘`);
        continue;
      }
      const target = path.join(dir, name);
      await writeFile(target, buffer);
      saved.push({ name, path: target, size: buffer.length, source: data.file_id ? 'file_id' : 'url' });
      options?.logger?.info?.(`收到 QQ 文件：${name}（${buffer.length} 字节）→ ${target}`);
    } catch (error) {
      notes.push(`${name} 下载出错：${String(error instanceof Error ? error.message : error)}`);
    }
  }

  return { saved, notes };
}

/** 拼给她的那句提示（说人话，不塞原始字段） */
export function describeInboundFiles(saved) {
  if (!Array.isArray(saved) || saved.length === 0) return '';
  const lines = saved.map(
    (item) => `${item.name}（${item.size} 字节）→ ${item.path}`,
  );
  return `（他发来了文件，已经落到 inbox：${lines.join('；')}。要读就用 doc_read / pdf_read 读那个路径；读不出来的格式就直说读不了。）`;
}