#!/usr/bin/env node
/**
 * 重建 app.asar：把指定包内路径替换成本地文件，其余原样拷过去。
 *
 * 用法：
 *   node scripts/asar-rebuild.mjs --from <旧 asar> --to <新 asar> --replace "包内路径=本地文件" [--replace ...]
 *
 * 只做「换几个文件」，不动目录结构与 unpacked 标记；写完会抽样校验 sha256。
 */
import { openSync, readSync, fstatSync, writeSync, closeSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

process.noAsar = true;

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const index = args.indexOf(name);
  return index < 0 ? fallback : args[index + 1];
};
const from = getArg('--from', 'D:\\deepseek\\resources\\app.asar');
const to = getArg('--to', `${from}.new`);
const replacePairs = [];
for (let index = 0; index < args.length; index += 1) {
  if (args[index] !== '--replace') continue;
  const value = args[index + 1] ?? '';
  const eq = value.indexOf('=');
  if (eq < 1) throw new Error(`--replace 要写成 包内路径=本地文件：${value}`);
  replacePairs.push({ path: value.slice(0, eq), file: value.slice(eq + 1) });
}
if (replacePairs.length === 0) throw new Error('没给 --replace');

/** 读 header：返回 header 对象、JSON 起点、dataStart */
const fd = openSync(from, 'r');
const size = fstatSync(fd).size;
const pre = Buffer.alloc(16);
readSync(fd, pre, 0, 16, 0);
const pickleSize = pre.readUInt32LE(0);
const headerBufLen = pre.readUInt32LE(4);
const headBuf = Buffer.alloc(headerBufLen);
readSync(fd, headBuf, 0, headerBufLen, 8);
const jsonStartInBuf = headBuf.indexOf('{"files"');
if (jsonStartInBuf < 0) throw new Error('header 里找不到 {"files"');
const jsonLen = headBuf.readUInt32LE(4);
const jsonText = headBuf.subarray(jsonStartInBuf, jsonStartInBuf + jsonLen).toString('utf8');
const header = JSON.parse(jsonText);
console.log(`旧包 ${size} 字节；pickleSize=${pickleSize} headerBufLen=${headerBufLen} jsonLen=${jsonLen} jsonStartInBuf=${jsonStartInBuf}`);

const packedFiles = [];
const walk = (node, prefix) => {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const full = prefix ? `${prefix}/${name}` : name;
    if (entry.files) walk(entry, full);
    else if (!entry.unpacked) packedFiles.push({ path: full, node: entry, size: entry.size ?? 0, offset: Number(entry.offset ?? 0) });
  }
};
walk(header, '');
packedFiles.sort((left, right) => left.offset - right.offset);
const dataStart = size - packedFiles.reduce((sum, entry) => sum + entry.size, 0);
console.log(`包内文件 ${packedFiles.length}（packed）；dataStart=${dataStart}`);

/** 按内容 sha256 + 分块 */
const integrityOf = (buffer) => {
  const blockSize = 4194304;
  const blocks = [];
  for (let offset = 0; offset < buffer.length; offset += blockSize) {
    blocks.push(createHash('sha256').update(buffer.subarray(offset, Math.min(buffer.length, offset + blockSize))).digest('hex'));
  }
  return { algorithm: 'SHA256', hash: createHash('sha256').update(buffer).digest('hex'), blockSize, blocks };
};

// 读出要替换的内容
const replacements = new Map();
for (const pair of replacePairs) {
  const buffer = readFileSync(pair.file);
  replacements.set(pair.path, buffer);
  console.log(`替换 ${pair.path} ← ${pair.file}（${buffer.length} 字节）`);
}

// 重算 offset 与新 header
let cursor = 0;
const newContents = [];
for (const entry of packedFiles) {
  const replaced = replacements.get(entry.path);
  const buffer = replaced ?? Buffer.alloc(entry.size);
  if (replaced === undefined) readSync(fd, buffer, 0, entry.size, dataStart + entry.offset);
  entry.node.size = buffer.length;
  entry.node.offset = String(cursor);
  entry.node.integrity = integrityOf(buffer);
  newContents.push(buffer);
  cursor += buffer.length;
}
const newHeaderJson = JSON.stringify(header);
const jsonBuffer = Buffer.from(newHeaderJson, 'utf8');
// headerBuf 的 pickle 布局：[uint32 payloadSize][uint32 strLen][json bytes][pad]
// pad 让 (4 + strLen + pad) 对齐到 4；strLen 必须正好是 JSON 的字节长度（多写 4 字节就会出现
// 「JSON 尾部混进 \0\0\0」→ Electron 直接报 Failed to parse header，20261117 踩过一次）
const padding = (4 - ((jsonBuffer.length + 4) % 4)) % 4;
const payload = Buffer.concat([Buffer.alloc(4), jsonBuffer, Buffer.alloc(padding)]);
payload.writeUInt32LE(jsonBuffer.length, 0);
const newHeaderBuf = Buffer.alloc(4 + payload.length);
newHeaderBuf.writeUInt32LE(payload.length, 0);
payload.copy(newHeaderBuf, 4);
if (newHeaderBuf.readUInt32LE(4) !== jsonBuffer.length) throw new Error('header 自检失败：strLen 和 JSON 长度对不上');
if ((newHeaderBuf.readUInt32LE(0) + 4) !== newHeaderBuf.length) throw new Error('header 自检失败：payloadSize 和 headerBuf 长度对不上');

const newPre = Buffer.alloc(8);
newPre.writeUInt32LE(4, 0);
newPre.writeUInt32LE(newHeaderBuf.length, 4);

const newDataStart = 8 + newHeaderBuf.length;
console.log(`新 header ${newHeaderBuf.length} 字节；新 dataStart=${newDataStart}；内容 ${cursor} 字节；总计 ${newDataStart + cursor} 字节`);

const out = openSync(to, 'w');
writeSync(out, Buffer.concat([newPre, newHeaderBuf]));
let written = 0;
for (const buffer of newContents) {
  writeSync(out, buffer);
  written += buffer.length;
}
closeSync(out);
closeSync(fd);

if (written !== cursor) throw new Error(`写出字节不匹配：${written} != ${cursor}`);
console.log(`已写出 ${to}`);

// 校验：把新包读回来，逐文件比 sha256（替换的就比替换后的内容）
const verifyFd = openSync(to, 'r');
// 先按 Electron 的读法把 header 解析一遍（这里坏了宿主就起不来）
const vpre = Buffer.alloc(16);
readSync(verifyFd, vpre, 0, 16, 0);
const vHeaderLen = vpre.readUInt32LE(4);
const vHead = Buffer.alloc(vHeaderLen);
readSync(verifyFd, vHead, 0, vHeaderLen, 8);
const vPayloadSize = vHead.readUInt32LE(0);
const vStrLen = vHead.readUInt32LE(4);
const vJsonText = vHead.subarray(8, 8 + vStrLen).toString('utf8');
if ((vPayloadSize + 4) !== vHead.length) throw new Error(`header 回读失败：payloadSize=${vPayloadSize} 与 headerBuf 长度 ${vHead.length} 不符`);
JSON.parse(vJsonText);
console.log(`header 回读通过：payloadSize=${vPayloadSize} strLen=${vStrLen}，JSON.parse OK`);
let bad = 0;
let checked = 0;
for (let index = 0; index < packedFiles.length; index += 1) {
  const entry = packedFiles[index];
  const expected = newContents[index];
  // 抽样：每隔一段抽查一次，加上所有替换过的文件
  if (index % 97 !== 0 && !replacements.has(entry.path)) continue;
  const buf = Buffer.alloc(expected.length);
  const offset = newDataStart + Number(entry.node.offset);
  readSync(verifyFd, buf, 0, buf.length, offset);
  checked += 1;
  if (createHash('sha256').update(buf).digest('hex') !== createHash('sha256').update(expected).digest('hex')) {
    bad += 1;
    console.log(`校验不符：${entry.path}`);
  }
}
closeSync(verifyFd);
console.log(`抽样校验 ${checked} 个文件，不符 ${bad} 个`);
if (bad > 0) {
  console.log('校验没过，别拿这个包去替换');
  process.exit(1);
}