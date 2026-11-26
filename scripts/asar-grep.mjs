#!/usr/bin/env node
/**
 * 在 app.asar 里搜字符串，并报出命中落在哪个文件里（用 header 的 offset 反查）。
 * 用法：node scripts/asar-grep.mjs "要搜的字符串" [最多命中处]
 */
import { openSync, readSync, fstatSync } from 'node:fs';

process.noAsar = true;

const file = process.env.ASAR || 'D:\\deepseek\\resources\\app.asar';
const needleText = process.argv[2] ?? '';
const maxHits = Number(process.argv[3] ?? 12);
if (!needleText) {
  console.log('要给一个搜索串');
  process.exit(1);
}

const fd = openSync(file, 'r');
const size = fstatSync(fd).size;

// ---- header ----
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
const walk = (node, prefix) => {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const full = prefix ? `${prefix}/${name}` : name;
    if (entry.files) walk(entry, full);
    else if (!entry.unpacked) files.push({ path: full, size: entry.size ?? 0, offset: Number(entry.offset ?? 0) });
  }
};
walk(header, '');
files.sort((a, b) => a.offset - b.offset);
// 内容区起点 = 文件尾部往前推（所有 packed 文件的 size 之和），比手算 pickle 前缀稳
const dataStart = size - files.reduce((sum, entry) => sum + entry.size, 0);
const looksLikePath = (hit) => {
  const abs = hit - dataStart;
  let lo = 0;
  let hi = files.length - 1;
  let found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (files[mid].offset <= abs) {
      found = files[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found && abs <= found.offset + found.size ? found.path : null;
};

// ---- 搜 ----
const needle = Buffer.from(needleText, 'utf8');
const chunk = 8 * 1024 * 1024;
let pos = 0;
let tail = Buffer.alloc(0);
let tailBase = 0;
const hits = [];
while (pos < size && hits.length < maxHits) {
  const len = Math.min(chunk, size - pos);
  const buf = Buffer.alloc(len);
  readSync(fd, buf, 0, len, pos);
  const data = tail.length ? Buffer.concat([tail, buf]) : buf;
  const base = tail.length ? tailBase : pos;
  let idx = data.indexOf(needle);
  while (idx >= 0) {
    hits.push({ abs: base + idx, data, idx });
    idx = data.indexOf(needle, idx + 1);
    if (hits.length >= maxHits) break;
  }
  tail = data.subarray(Math.max(0, data.length - needle.length - 1));
  tailBase = base + data.length - tail.length;
  pos += len;
}

console.log(`asar=${file} size=${size} 命中 ${hits.length} 处（上限 ${maxHits}）`);
for (const hit of hits) {
  const path = looksLikePath(hit.abs);
  const start = Math.max(0, hit.idx - 260);
  const end = Math.min(hit.data.length, hit.idx + needle.length + 320);
  const text = hit.data.subarray(start, end).toString('utf8').replace(/\s+/g, ' ');
  console.log(`\n[${path ?? '（未落在文件里）'} @${hit.abs}]\n${text}`);
}