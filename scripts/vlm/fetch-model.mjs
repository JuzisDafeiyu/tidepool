/**
 * 从 ModelScope 拉 Qwen3-VL 模型（GitHub / HuggingFace 这边都下不动）
 *
 * 用法：
 *   node scripts/vlm/fetch-model.mjs
 *   node scripts/vlm/fetch-model.mjs Qwen/Qwen3-VL-4B-Instruct data/models/Qwen3-VL-4B-Instruct
 *
 * 只下模型仓库里的普通文件；已存在且大小一致就跳过，断了重跑即可续。
 */
import { createWriteStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const repo = process.argv[2] ?? 'Qwen/Qwen3-VL-4B-Instruct';
const target = process.argv[3] ?? 'data/models/Qwen3-VL-4B-Instruct';
const base = 'https://modelscope.cn';

const listing = await fetch(
  `${base}/api/v1/models/${repo}/repo/files`,
  { signal: AbortSignal.timeout(30_000) },
).then((response) => {
  if (!response.ok) throw new Error(`列文件失败：HTTP ${response.status}`);
  return response.json();
});

const files = (listing.Data?.Files ?? []).filter((item) => item.Type !== 'tree');
if (files.length === 0) throw new Error('仓库里没有可下载的文件');

const total = files.reduce((sum, item) => sum + item.Size, 0);
console.log(`仓库 ${repo}：${files.length} 个文件，共 ${(total / 1024 ** 3).toFixed(1)}GB`);

let done = 0;
for (const file of files) {
  const out = join(target, file.Name);
  const exist = await stat(out).catch(() => null);
  if (exist && exist.size === file.Size) {
    done += file.Size;
    continue;
  }

  await mkdir(dirname(out), { recursive: true });
  const url = `${base}/models/${repo}/resolve/master/${file.Name}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(600_000) });
  if (!response.ok || !response.body) {
    throw new Error(`下载 ${file.Name} 失败：HTTP ${response.status}`);
  }

  const started = Date.now();
  await pipeline(Readable.fromWeb(response.body), createWriteStream(out));
  done += file.Size;

  const seconds = Math.max(1, (Date.now() - started) / 1000);
  const speed = (file.Size / 1024 / 1024 / seconds).toFixed(1);
  console.log(
    `${file.Name}  ${(file.Size / 1024 ** 2).toFixed(0)}MB  ${speed}MB/s  总进度 ${(
      (done / total) * 100
    ).toFixed(1)}%`,
  );
}

console.log(`完成：${target}`);
