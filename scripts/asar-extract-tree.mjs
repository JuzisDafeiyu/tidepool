#!/usr/bin/env node
/**
 * 从 app.asar 里整树提取：给一个包内路径前缀，把下面的 packed 文件都写到本地。
 * 用法：node scripts/asar-extract-tree.mjs "dsh/node_modules/@deepseek-ai/dsh-api-session-controller" [输出目录]
 */
import { openSync, readSync, fstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

process.noAsar = true;

const file = process.env.ASAR || 'D:\\deepseek\\resources\\app.asar';
const prefix = (process.argv[2] ?? '').replace(/\/+$/, '');
const outRoot = process.argv[3] ?? 'data/asar-out';
if (!prefix) {
  console.log('要给一个包内路径前缀');
  process.exit(1);
}

const fd = openSync(file, 'r');
const size = fstatSync(fd).size;
const pre = Buffer.alloc(16);
readSync(fd, pre, 0, 16, 0);
const headerStringSize = pre.readUInt32LE(4);
const head = Buffer.alloc(headerStringSize + 4096);
readSync(fd, head, 0, head.length, 0);
const jsonStart = head.indexOf('{"files"');
const window = head.subarray(jsonStart, jsonStart + headerStringSize);
const jsonEnd = window.lastIndexOf(0x7d) + 1;
const header = JSON.parse(window.subarray(0, jsonEnd).toString('utf8'));

const files = [];
const walk = (node, path) => {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const full = path ? `${path}/${name}` : name;
    if (entry.files) walk(entry, full);
    else files.push({ path: full, size: entry.size ?? 0, offset: Number(entry.offset ?? 0), unpacked: Boolean(entry.unpacked) });
  }
};
walk(header, '');
const packed = files.filter((entry) => !entry.unpacked);
const dataStart = size - packed.reduce((sum, entry) => sum + entry.size, 0);

const picked = files.filter((entry) => entry.path === prefix || entry.path.startsWith(`${prefix}/`));
console.log(`匹配 ${picked.length} 个文件`);
let bytes = 0;
for (const entry of picked) {
  if (entry.unpacked) continue;
  const out = join(outRoot, entry.path);
  mkdirSync(dirname(out), { recursive: true });
  const buf = Buffer.alloc(entry.size);
  readSync(fd, buf, 0, entry.size, dataStart + entry.offset);
  writeFileSync(out, buf);
  bytes += entry.size;
}
console.log(`已写出 ${picked.filter((e) => !e.unpacked).length} 个文件，共 ${(bytes / 1024 / 1024).toFixed(1)} MB → ${join(outRoot, prefix)}`);