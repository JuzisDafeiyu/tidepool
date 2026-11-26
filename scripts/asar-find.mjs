#!/usr/bin/env node
/**
 * 在 app.asar 里按字节找一段字符串，打印偏移和上下文。
 * 用法：node scripts/asar-find.mjs "active write handle" [关键字长度上限]
 * 只为「查宿主实现」用：asar 没压缩，字符串能直接搜到。
 */
import { openSync, fstatSync, readSync } from 'node:fs';

// Electron 的 fs 包装会把 *.asar 当成「包里的路径」，这里要按原始文件读，先关掉它
process.noAsar = true;

const target = process.argv[2] ?? 'active write handle';
const limit = Number(process.argv[3] ?? 4000);
const file = process.env.ASAR || 'D:\\deepseek\\resources\\app.asar';

const fd = openSync(file, 'r');
const size = fstatSync(fd).size;
const needle = Buffer.from(target, 'utf8');
const chunk = 8 * 1024 * 1024;

let pos = 0;
let tail = Buffer.alloc(0);
const hits = [];
while (pos < size && hits.length < 8) {
  const len = Math.min(chunk, size - pos);
  const buf = Buffer.alloc(len);
  readSync(fd, buf, 0, len, pos);
  const data = tail.length ? Buffer.concat([tail, buf]) : buf;
  let idx = data.indexOf(needle);
  while (idx >= 0) {
    hits.push({ at: idx, data });
    idx = data.indexOf(needle, idx + 1);
    if (hits.length >= 8) break;
  }
  tail = data.subarray(Math.max(0, data.length - needle.length - 1));
  pos += len;
}

console.log(`asar=${file} size=${size} 命中 ${hits.length} 处`);
for (const hit of hits.slice(0, 4)) {
  const start = Math.max(0, hit.at - 600);
  const end = Math.min(hit.data.length, start + 600 + needle.length + 600);
  const text = hit.data.subarray(start, end).toString('utf8').replace(/\s+/g, ' ');
  console.log(`\n[offset ${hit.at}]\n${text.slice(0, limit)}`);
}