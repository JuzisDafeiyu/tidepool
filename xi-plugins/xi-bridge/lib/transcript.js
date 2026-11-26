// @ts-check
/**
 * 读 dsh 的会话存档（只读）。
 *
 * 为什么需要它：橘子 20261107 晚上定的方案是「QQ 一条、界面一条」，两条会话各有写句柄、
 * 互不抢；但他补了一句「要相连接，记忆不能断片」。宿主把会话按**追加的 zstd 帧**存成
 * `.dsh/sessions/<工作区>/<会话id>/session.v4.jsonl.zstd`，一帧一条事件，
 * 所以这里按帧切开、逐帧解压、再按行解析。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** @param {Buffer} buf @returns {Buffer[]} */
function splitFrames(buf) {
  /** @type {number[]} */
  const cuts = [];
  for (let i = 0; i + 3 < buf.length; i += 1) {
    if (buf[i] === MAGIC[0] && buf[i + 1] === MAGIC[1] && buf[i + 2] === MAGIC[2] && buf[i + 3] === MAGIC[3]) {
      cuts.push(i);
    }
  }
  /** @type {Buffer[]} */
  const frames = [];
  for (let i = 0; i < cuts.length; i += 1) {
    const end = i + 1 < cuts.length ? cuts[i + 1] : buf.length;
    frames.push(buf.subarray(cuts[i], end));
  }
  return frames;
}

/** @param {string} file */
export function readAllLines(file) {
  let raw;
  try {
    raw = fs.readFileSync(file);
  } catch {
    return [];
  }
  /** @type {string[]} */
  const lines = [];
  const frames = file.endsWith('.zstd') ? splitFrames(raw) : [raw];
  for (const frame of frames) {
    let text = '';
    try {
      text = zlib.zstdDecompressSync(frame).toString('utf8');
    } catch {
      continue; // 半帧（正在写）跳过
    }
    for (const line of text.split('\n')) {
      if (line.trim()) lines.push(line);
    }
  }
  return lines;
}

/**
 * 从一条会话里取最近 N 条「他说的话 / 她回的话」。
 * 只认文本，工具输出、思考过程一律不要——桥要的是对话，不是日志。
 * @param {string} file
 * @param {number} [limit]
 * @returns {{ at: number, who: '他' | '她', text: string }[]}
 */
export function readRecentTurns(file, limit = 8) {
  /** @type {{ at: number, who: '他' | '她', text: string }[]} */
  const out = [];
  for (const line of readAllLines(file)) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type !== 'message') continue;
    const role = String(event?.role ?? event?.message?.role ?? '');
    if (role !== 'user' && role !== 'assistant') continue;
    const content = event?.content ?? event?.message?.content ?? '';
    let text = '';
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) {
      text = content
        .map((part) => (typeof part === 'string' ? part : String(part?.text ?? '')))
        .filter(Boolean)
        .join(' ');
    }
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (/^\[\s*语音\s*\]|^\[表情:/.test(text)) text = text.replace(/^\[\s*语音\s*\]\s*/, '');
    out.push({ at: Number(event?.at ?? event?.timestamp ?? 0) || 0, who: role === 'user' ? '他' : '她', text: text.slice(0, 160) });
  }
  return out.slice(-limit);
}

/** 扫一个工作区的会话目录：`[{id, file, mtime}]` @param {string} dir */
function listSessionDirs(dir) {
  /** @type {{ id: string, file: string, mtime: number }[]} */
  const found = [];
  /** @type {string[]} */
  let children = [];
  try {
    children = fs.readdirSync(dir);
  } catch {
    return found;
  }
  for (const child of children) {
    const sub = path.join(dir, child);
    let stat;
    try {
      stat = fs.statSync(sub);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.jsonl']) {
      const file = path.join(sub, name);
      if (!fs.existsSync(file)) continue;
      let mtime = 0;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch {
        /* 忽略 */
      }
      found.push({ id: child, file, mtime });
      break;
    }
  }
  return found;
}

/**
 * 按 id 精确找一条会话（真身锚定用）。
 * @param {{ id: string, root?: string }} input
 * @returns {{ id: string, file: string, mtime: number } | null}
 */
export function findSessionById({ id, root }) {
  const base = root ?? path.join(os.homedir(), '.dsh', 'sessions');
  /** @type {string[]} */
  let workspaces = [];
  try {
    workspaces = fs.readdirSync(base);
  } catch {
    return null;
  }
  for (const ws of workspaces) {
    const wsDir = path.join(base, ws);
    let stat;
    try {
      stat = fs.statSync(wsDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const hit = listSessionDirs(wsDir).find((entry) => entry.id === id);
    if (hit) return hit;
  }
  return null;
}

/**
 * 找「另一条」会话：除了自己以外、最近动过的那条。
 * @param {{ selfId: string, root?: string }} input
 * @returns {{ id: string, file: string, mtime: number } | null}
 */
export function findPeerSession({ selfId, root }) {
  const base = root ?? path.join(os.homedir(), '.dsh', 'sessions');
  /** @type {{ id: string, file: string, mtime: number }[]} */
  const all = [];
  /** @type {string[]} */
  let workspaces = [];
  try {
    workspaces = fs.readdirSync(base);
  } catch {
    return null;
  }
  for (const ws of workspaces) {
    const wsDir = path.join(base, ws);
    let stat;
    try {
      stat = fs.statSync(wsDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    all.push(...listSessionDirs(wsDir));
  }
  const peers = all.filter((entry) => entry.id !== selfId).sort((a, b) => b.mtime - a.mtime);
  return peers[0] ?? null;
}