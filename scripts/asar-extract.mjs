#!/usr/bin/env node
/**
 * 从 app.asar 里提取一个文件到本地（按包内路径）。
 * 用法：node scripts/asar-extract.mjs <包内路径> [输出目录，默认 data/asar-out]
 */
import { openSync, readSync, fstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

process.noAsar = true;

const file = process.env.ASAR || 'D:\\deepseek\\resources\\app.asar';
const targetPath = process.argv[2];
const outRoot = process.argv[3] ?? 'data/asar-out';
if (!targetPath) {
  console.log('要给一个包内路径');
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

let node = header;
for (const part of targetPath.split('/')) {
  node = node.files?.[part];
  if (!node) {
    console.log(`找不到：${targetPath}`);
    process.exit(1);
  }
}
if (node.files) {
  console.log(`这是个目录：${targetPath}`);
  process.exit(1);
}
if (node.unpacked) {
  console.log(`这是 unpacked 文件，直接从 app.asar.unpacked 读：${targetPath}`);
}

const allPacked = [];
const walk = (n, prefix) => {
  for (const [name, entry] of Object.entries(n.files ?? {})) {
    const full = prefix ? `${prefix}/${name}` : name;
    if (entry.files) walk(entry, full);
    else if (!entry.unpacked) allPacked.push(entry.size ?? 0);
  }
};
walk(header, '');
const dataStart = size - allPacked.reduce((sum, n) => sum + n, 0);

const buf = Buffer.alloc(node.size);
readSync(fd, buf, 0, node.size, dataStart + Number(node.offset ?? 0));

const out = join(outRoot, targetPath);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, buf);
console.log(`已提取 ${targetPath} (${node.size} 字节) → ${out}`);