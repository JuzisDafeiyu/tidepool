#!/usr/bin/env node
/**
 * 校验一个 asar 结构能不能被 Electon 正常读：header 能解析、文件 offset 连续、末尾对齐。
 * 用法：node scripts/asar-check.mjs [asar 路径]
 */
import { openSync, readSync, fstatSync } from 'node:fs';

process.noAsar = true;

const file = process.argv[2] ?? process.env.ASAR ?? 'D:\\deepseek\\resources\\app.asar';
const fd = openSync(file, 'r');
const size = fstatSync(fd).size;
const pre = Buffer.alloc(16);
readSync(fd, pre, 0, 16, 0);
const pickleSize = pre.readUInt32LE(0);
const headerBufLen = pre.readUInt32LE(4);
const headBuf = Buffer.alloc(headerBufLen);
readSync(fd, headBuf, 0, headerBufLen, 8);
const payloadSize = headBuf.readUInt32LE(0);
const strLen = headBuf.readUInt32LE(4);
console.log(`${file}：${size} 字节`);
console.log(`  前序 pickleSize=${pickleSize} headerBufLen=${headerBufLen}`);
console.log(`  header payloadSize=${payloadSize} strLen=${strLen}`);
if (pickleSize !== 4) throw new Error(`前序 pickleSize 应该是 4，实际 ${pickleSize}`);
if (payloadSize + 4 !== headerBufLen) throw new Error('payloadSize 与 headerBuf 长度不符');
if (strLen > payloadSize - 4) throw new Error('strLen 超出 payload 范围');

const jsonText = headBuf.subarray(8, 8 + strLen).toString('utf8');
const header = JSON.parse(jsonText);
console.log(`  JSON.parse 通过（${jsonText.length} 字符）`);

const files = [];
const walk = (node, prefix) => {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const full = prefix ? `${prefix}/${name}` : name;
    if (entry.files) walk(entry, full);
    else files.push({ path: full, size: entry.size ?? 0, offset: Number(entry.offset ?? 0), unpacked: Boolean(entry.unpacked) });
  }
};
walk(header, '');
const packed = files.filter((entry) => !entry.unpacked).sort((left, right) => left.offset - right.offset);
const dataStart = size - packed.reduce((sum, entry) => sum + entry.size, 0);
let cursor = 0;
let overlaps = 0;
for (const entry of packed) {
  if (entry.offset !== cursor) overlaps += 1;
  cursor = Math.max(cursor, entry.offset + entry.size);
}
console.log(`  文件 ${files.length}（packed ${packed.length}，unpacked ${files.length - packed.length}）`);
console.log(`  dataStart=${dataStart}；内容区长度=${cursor}；offset 不连续 ${overlaps} 处`);
if (overlaps > 0) throw new Error('文件 offset 不连续，Electron 可能读错');
if (dataStart + cursor !== size) throw new Error(`内容区末尾对不上：${dataStart} + ${cursor} != ${size}`);
console.log('  结构自检通过 ✅');