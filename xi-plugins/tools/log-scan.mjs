#!/usr/bin/env node
// @ts-check
/**
 * 日志巡检：把最近几天的 warn / error 归并成「同一类出了几次」，并给一条样例。
 *
 * 为什么要有它：前面几个真 bug（插话被记成失败、会话滚动时的接管、preflight 读错层）都是
 * **翻日志翻出来的**。每批收尾扫一眼，比事后回忆强。
 *
 * 数据来源（都只读）：
 *   `data/xi-logs/xi-YYYYMMDD.log`      插件日志，文本行 `[YYYYMMDD HH:mm:ss] LEVEL  正文`
 *   `data/errors/error-YYYY-MM.jsonl`    结构化错误（level / component / event / message）
 *   `data/logs/*.log`                    其它（嵌入服务等）
 *
 *   node xi-plugins/tools/log-scan.mjs            # 最近 3 天，只列 warn / error
 *   node xi-plugins/tools/log-scan.mjs --days 7
 *   node xi-plugins/tools/log-scan.mjs --json     # 机器读
 *   node xi-plugins/tools/log-scan.mjs --all      # 连 info 一起（一般用不着）
 *
 * 归并规则：把数字、十六进制、引号里的 id、路径后缀都抹平成 `<n>` / `<id>`，同一类才凑得起来。
 * **它不判断严重性**——只负责把「看起来一样的行」折成一条，判断留给人。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const DATA = path.join(REPO, 'data');

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const keepInfo = args.includes('--all');
const daysArg = args.findIndex((a) => a === '--days');
const days = daysArg >= 0 ? Math.max(1, Number(args[daysArg + 1]) || 3) : 3;

/** 最近 N 天包含今天 */
function dayStamps(n) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    out.push(`${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`);
  }
  return out;
}

const stamps = dayStamps(days);
const months = [...new Set(stamps.map((s) => `${s.slice(0, 4)}-${s.slice(4, 6)}`))];

/** 抹平可变部分，好归并 */
function normalize(text) {
  return String(text)
    .replace(/\b[0-9a-f]{8,}\b/gi, '<hash>')
    .replace(/D:\\[^\s"']+/g, '<path>')
    .replace(/file:\/\/\/[^\s"')]+/g, '<url>')
    .replace(/\b\d{4,}\b/g, '<n>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

/** @type {Map<string, {key:string, level:string, source:string, count:number, first:string, last:string, sample:string}>} */
const groups = new Map();
/** @type {{level:string, source:string, text:string}[]} */
const all = [];

const push = (/** @type {string} */ level, /** @type {string} */ source, /** @type {string} */ ts, /** @type {string} */ text) => {
  const norm = normalize(text);
  if (!norm) return;
  const key = `${level}|${source}|${norm}`;
  const hit = groups.get(key);
  if (hit) {
    hit.count += 1;
    hit.last = ts;
  } else {
    groups.set(key, { key, level, source, count: 1, first: ts, last: ts, sample: text.slice(0, 240) });
  }
  all.push({ level, source, text });
};

/* ── 1. 插件文本日志 ── */
for (const stamp of stamps) {
  const file = path.join(DATA, 'xi-logs', `xi-${stamp}.log`);
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\[(\d{8} \d{2}:\d{2}:\d{2})\]\s+(INFO|WARN|ERROR|DEBUG)\s+(.*)$/.exec(line);
    if (!m) continue;
    const level = m[2];
    if (!keepInfo && level !== 'WARN' && level !== 'ERROR') continue;
    push(level, 'xi-logs', m[1], m[3]);
  }
}

/* ── 2. 结构化错误 ── */
for (const month of months) {
  const file = path.join(DATA, 'errors', `error-${month}.jsonl`);
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const level = String(row.level ?? 'error').toUpperCase();
    if (!keepInfo && level !== 'WARN' && level !== 'ERROR' && level !== 'ERRORS') continue;
    const ts = String(row.ts ?? '').replace('T', ' ').slice(0, 19);
    const where = [row.component, row.event].filter(Boolean).join(' / ') || 'error';
    push(level === 'ERRORS' ? 'ERROR' : level, `errors:${where}`, ts, String(row.message ?? ''));
  }
}

/* ── 3. 其它文本日志（嵌服务等） ── */
{
  const dir = path.join(DATA, 'logs');
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.log')) continue;
      const file = path.join(dir, name);
      const stat = fs.statSync(file);
      // 只看最近 days 天内动过的
      if (Date.now() - stat.mtimeMs > days * 86_400_000) continue;
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (!/error|warn|fail|拒绝|失败/i.test(line)) continue;
        push('WARN', `logs:${name}`, '', line);
      }
    }
  }
}

const rows = [...groups.values()].sort((a, b) => b.count - a.count);
if (asJson) {
  console.log(JSON.stringify({ days, checkedAt: new Date().toISOString(), groups: rows }, null, 2));
} else {
  const where = [path.join(os.homedir(), '.dsh', 'profiles', 'desktop')];
  void where;
  console.log(`【日志巡检】最近 ${days} 天（${stamps.join(' / ')}）｜仓库 ${path.basename(REPO)}`);
  if (rows.length === 0) console.log('没扫到 warn / error。');
  else {
    console.log(`共 ${rows.length} 类，${rows.reduce((n, r) => n + r.count, 0)} 行。\n`);
    for (const r of rows.slice(0, 25)) {
      const when = r.first ? `${r.first}${r.last && r.last !== r.first ? ` → ${r.last}` : ''}` : '（无时间戳）';
      console.log(`${r.level === 'ERROR' ? '❌' : '⚠'} ×${String(r.count).padEnd(3)} [${r.source}] ${when}`);
      console.log(`    ${r.sample}`);
    }
    if (rows.length > 25) console.log(`\n…还有 ${rows.length - 25} 类没列（--json 能拿全）`);
  }
  console.log('\n（归并已经把数字 / hash / 路径抹平；同类凑在一起不等于同一个原因，判断还是要看样例。）');
}