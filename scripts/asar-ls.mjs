#!/usr/bin/env node
/**
 * 列出 app.asar 里的文件树（不用 @electron/asar，手解 header）。
 * 用法：node scripts/asar-ls.mjs [过滤子串] [最多几条]
 */
import { openSync, readSync, fstatSync } from 'node:fs';

process.noAsar = true;

const file = process.env.ASAR || 'D:\\deepseek\\resources\\app.asar';
const filter = process.argv[2] ?? '';
const limit = Number(process.argv[3] ?? 200);

const fd = openSync(file, 'r');
const size = fstatSync(fd).size;

// asar header: [uint32 …][uint32 headerSize]，JSON 从 '{"files"' 开始，长度 headerStringSize
const pre = Buffer.alloc(16);
readSync(fd, pre, 0, 16, 0);
const pickleSize = pre.readUInt32LE(0);
const headerStringSize = pre.readUInt32LE(4);
const head = Buffer.alloc(headerStringSize + 4096);
readSync(fd, head, 0, head.length, 0);
// JSON 起点：直接找 '{"files"'（header 是 pickle 包的字符串，前面还有两层长度前缀）
const jsonStart = head.indexOf('{"files"');
// 尾部可能带 pickle 的对齐填充，只在 header 范围内取最后一个 '}' 收口
const window = head.subarray(jsonStart, jsonStart + headerStringSize);
const jsonEnd = window.lastIndexOf(0x7d) + 1;
const jsonText = window.subarray(0, jsonEnd).toString('utf8');
let header;
try {
  header = JSON.parse(jsonText);
} catch (error) {
  console.log(`header 解析失败：${String(error)}；pickleSize=${pickleSize} headerStringSize=${headerStringSize}`);
  console.log(jsonText.slice(0, 300));
  process.exit(1);
}

const rows = [];
const walk = (node, prefix) => {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const full = prefix ? `${prefix}/${name}` : name;
    if (entry.files) walk(entry, full);
    else rows.push({ path: full, size: entry.size ?? 0, offset: entry.offset, unpacked: Boolean(entry.unpacked) });
  }
};
walk(header, '');

const matched = filter ? rows.filter((row) => row.path.includes(filter)) : rows;
console.log(`共 ${rows.length} 个文件，匹配 ${matched.length} 个`);
for (const row of matched.slice(0, limit)) {
  console.log(`${String(row.size).padStart(10)} ${row.unpacked ? 'U' : ' '} ${row.path}`);
}