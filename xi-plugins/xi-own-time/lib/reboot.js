// @ts-check
/**
 * 重启断点（20261117，橘子给的那件事）
 *
 * 为什么要有它：插件的代码改了不重启宿主就是老代码。她能自己按重启键，
 * 但「重启」等于把这一轮掐断——重启后没人喊她，她不会自己醒，那件事就断在半路上。
 *
 * 所以规矩是：**按重启键之前先写断点**，宿主起来之后第一件事就是读它，
 * 自己 resume 回那条会话、自己投一句「你重启了，断点写着 X，接着做」。
 *
 * 文件：`data/reboot-resume.json`（只存一条，最新的那条；过期就丢）
 */
import { readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';

/** 断点过期时间：超过这个时间还没被接上，就不接了（别隔了一夜忽然回一句牛头不对马嘴的） */
export const RESUME_TTL_MS = 20 * 60_000;

/**
 * 写一条断点。写完才让宿主重启，顺序不能反。
 * @param {{
 *   file: string,
 *   sessionId: string,
 *   doing?: string,
 *   next?: string,
 *   reason?: string,
 *   at?: number,
 * }} input
 */
export function saveResume(input) {
  const data = {
    at: Number(input.at ?? Date.now()),
    sessionId: String(input.sessionId ?? ''),
    doing: String(input.doing ?? '').slice(0, 500),
    next: String(input.next ?? '').slice(0, 500),
    reason: String(input.reason ?? '').slice(0, 200),
  };
  mkdirSync(path.dirname(input.file), { recursive: true });
  writeFileSync(input.file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return data;
}

/**
 * 读断点：过期 / 读不出来 / 没有 sessionId 都当没有。
 * @param {string} file
 * @param {number} [now]
 */
export function loadResume(file, now = Date.now()) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return null;
    if (!data.sessionId) return null;
    const at = Number(data.at ?? 0);
    if (!at || now - at > RESUME_TTL_MS) return { ...data, expired: true };
    return { ...data, expired: false };
  } catch {
    return null;
  }
}

/** 接上了 / 过期了都清掉：同一条断点只接一次 */
export function clearResume(file) {
  try {
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}