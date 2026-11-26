#!/usr/bin/env node
/**
 * reboot 断点的离线自检（不碰宿主、不重启任何东西）
 *
 *   node scripts/reboot-check.mjs
 *
 * 验的事：写→读回来的字段一不一样；过期的那条要标 expired；清掉之后读不到；
 * 空文件 / 坏 JSON / 没有 sessionId 都当「没有断点」，绝不能让宿主起来就崩。
 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { saveResume, loadResume, clearResume, RESUME_TTL_MS } from '../xi-plugins/xi-own-time/lib/reboot.js';

let pass = 0;
let fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) {
    pass += 1;
    console.log(`  ✅ ${name}`);
  } else {
    fail += 1;
    console.log(`  ❌ ${name} ${extra}`);
  }
};

const dir = mkdtempSync(path.join(tmpdir(), 'xi-reboot-'));
const file = path.join(dir, 'reboot-resume.json');

try {
  console.log('1. 写进去再读回来');
  const at = Date.now();
  const saved = saveResume({
    file,
    at,
    sessionId: 'private:12345',
    doing: '改 xi-own-time',
    next: '重启完验 dsh_restart',
    reason: '改完插件代码',
  });
  check('saveResume 返回写进去的东西', saved.sessionId === 'private:12345');
  const loaded = loadResume(file, at + 1000);
  check('读回来的会话对得上', loaded?.sessionId === 'private:12345');
  check('读回来的下一步对得上', loaded?.next === '重启完验 dsh_restart');
  check('没过期', loaded?.expired === false);

  console.log('2. 过期的那条要标出来');
  const stale = loadResume(file, at + RESUME_TTL_MS + 60_000);
  check('超过 TTL 标 expired', stale?.expired === true);

  console.log('3. 清掉之后读不到');
  check('clearResume 成功', clearResume(file) === true);
  check('清完读不到', loadResume(file) === null);
  check('再清一次不报错（已经没了）', clearResume(file) === false);

  console.log('4. 坏文件都不许抛');
  writeFileSync(file, '', 'utf8');
  check('空文件当没有', loadResume(file) === null);
  writeFileSync(file, '{ 这不是 json', 'utf8');
  check('坏 JSON 当没有', loadResume(file) === null);
  writeFileSync(file, JSON.stringify({ at: Date.now(), doing: 'x' }), 'utf8');
  check('缺 sessionId 当没有', loadResume(file) === null);
} finally {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 临时目录清不掉无所谓 */
  }
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败项'}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);