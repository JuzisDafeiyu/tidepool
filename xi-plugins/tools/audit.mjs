/**
 * 静态审计：扫常见坑，不追求零误报，只求不漏大问题。
 *
 * 检查：
 *   1. 定时器创建 > 清理（潜在泄漏 / 卸载后还在跑）
 *   2. ctx.on(...) 拿到的 off 没被调用（监听泄漏）
 *   3. JSON.parse 不在 try 里（坏数据会直接抛）
 *   4. 数组下标 [0] / find() 后直接取属性（可能 undefined）
 *   5. ctx.get('x', false) 后没判空
 *   6. void 一个可能抛的 async 调用（未捕获就会 unhandledRejection）
 *
 * 用法：node xi-plugins/tools/audit.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGINS = path.resolve(HERE, '..');

const files = [];
for (const dir of fs.readdirSync(PLUGINS, { withFileTypes: true })) {
  if (!dir.isDirectory() || !dir.name.startsWith('xi-')) continue;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules') continue;
        walk(full);
      } else if (/\.(js|mjs)$/.test(e.name)) files.push(full);
    }
  };
  walk(path.join(PLUGINS, dir.name));
}

let issues = 0;
const rel = (f) => path.relative(PLUGINS, f).replace(/\\/g, '/');

/** 找到某行在不在 try 块里（粗判：向上看 12 行有没有 try，且没被 catch 收尾） */
function nearTry(lines, index, back = 12) {
  for (let i = index; i >= Math.max(0, index - back); i -= 1) {
    if (/\btry\s*\{/.test(lines[i])) return true;
    if (/\bcatch\s*\(/.test(lines[i]) && i < index) return false;
  }
  return false;
}

console.log('=== 1. 定时器 ===');
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  const st = (text.match(/setTimeout\(/g) || []).length;
  const si = (text.match(/setInterval\(/g) || []).length;
  const ct = (text.match(/clearTimeout\(/g) || []).length;
  const ci = (text.match(/clearInterval\(/g) || []).length;
  if (st > ct || si > ci) {
    issues += 1;
    console.log(`  ⚠ ${rel(file)}：setTimeout ${st}/clearTimeout ${ct}，setInterval ${si}/clearInterval ${ci}`);
  }
}

console.log('\n=== 2. 事件监听（ctx.on 的 off 有没有用） ===');
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    // const off = ctx.on('x', ...) / const dispose = ctx.on(...)
    const m = /\b(?:const|let)\s+(\w+)\s*=\s*ctx\.on\??\.\(/.exec(line);
    if (!m) return;
    const name = m[1];
    const rest = lines.slice(i).join('\n');
    // 后面有没有用这个变量（off() / dispose() / typeof off === 'function'）
    if (!new RegExp(`(typeof\\s+${name}\\s*===|\\b${name}\\s*\\(\\)|\\b${name}\\?\\.\\(\\))`).test(rest)) {
      issues += 1;
      console.log(`  ⚠ ${rel(file)}:${i + 1} 监听 ${name} 拿了但没调用（卸载后可能泄漏）`);
    }
  });
}

console.log('\n=== 3. JSON.parse 保护 ===');
for (const file of files) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (!/JSON\.parse\(/.test(line)) return;
    if (/^\s*\/\//.test(line)) return;
    if (nearTry(lines, i)) return;
    issues += 1;
    console.log(`  ⚠ ${rel(file)}:${i + 1} JSON.parse 不在 try 里：${line.trim().slice(0, 80)}`);
  });
}

console.log('\n=== 4. 取下标 / find 后直接用（可能 undefined） ===');
for (const file of files) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    // xxx[0].yyy 或 xxx.find(...).yyy（同一行，没 ?.）
    if (/\w+\[\d+\]\.[a-zA-Z]/.test(line) && !/\?\./.test(line)) {
      if (/^\s*\/\//.test(line)) return;
      issues += 1;
      console.log(`  ⚠ ${rel(file)}:${i + 1} 下标后直接取属性：${line.trim().slice(0, 90)}`);
    }
    if (/\.find\([^)]*\)\.[a-zA-Z]/.test(line) && !/\?\./.test(line)) {
      if (/^\s*\/\//.test(line)) return;
      issues += 1;
      console.log(`  ⚠ ${rel(file)}:${i + 1} find 后直接取属性：${line.trim().slice(0, 90)}`);
    }
  });
}

console.log('\n=== 5. ctx.get(x, false) 拿了没判空 ===');
for (const file of files) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    // const x = ctx.get('y', false);  下一行直接用 x.foo
    const m = /\bconst\s+(\w+)\s*=\s*ctx\.get\??\.\(\s*['"]([\w-]+)['"]\s*,\s*false\s*\)/.exec(line);
    if (!m) return;
    const name = m[1];
    const next = (lines[i + 1] ?? '').trim();
    // 下一行直接用 name.xxx 且没有 ?. 也没有 if (!name)
    if (new RegExp(`^[^/]*\\b${name}\\.[a-zA-Z]`).test(next) && !next.includes('?.')) {
      // 前面有没有 if (!name) return
      const prev = (lines[i - 1] ?? '').trim();
      if (/if\s*\(\s*!/.test(prev)) return;
      issues += 1;
      console.log(`  ⚠ ${rel(file)}:${i + 1} ${name} 可能为空，下一行直接取属性：${next.slice(0, 70)}`);
    }
  });
}

console.log('\n=== 6. void 包裹的 async（未捕获会 unhandledRejection） ===');
for (const file of files) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    const m = /void\s+([\w.]+\([^)]*\))/.exec(line);
    if (!m) return;
    if (/^\s*\/\//.test(line)) return;
    // void ensureVectors() / void tick() 这类没 .catch 的
    if (!/\.catch\(/.test(line)) {
      // 允许：内部自己 try 的（handler 名带 try 特征的跳过不了，仅提示）
      issues += 1;
      console.log(`  · ${rel(file)}:${i + 1} void ${m[1]} 没有 .catch（确认它内部自己 try 了）`);
    }
  });
}

console.log(`\n${'='.repeat(50)}`);
console.log(issues === 0 ? '✅ 没扫出问题' : `扫出 ${issues} 处待确认（· 是提示级，⚠ 是要看的）`);
