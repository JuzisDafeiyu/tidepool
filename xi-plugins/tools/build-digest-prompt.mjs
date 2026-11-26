/**
 * 把旧栈的「摘要提示词」抽成纯文本（与 build-memory-prompt.mjs 同理，逐字搬）。
 * 用法：node xi-plugins/tools/build-digest-prompt.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.resolve('src/prompts/digest.prompt.ts');
const OUT = path.resolve('xi-plugins/xi-memory/prompts/digest.prompt.md');
const BT = String.fromCharCode(96);

const text = fs.readFileSync(SRC, 'utf8');
function literal(name) {
  const marker = 'export const ' + name + ' = ' + BT;
  const at = text.indexOf(marker);
  if (at < 0) throw new Error('没有找到导出：' + name);
  const start = at + marker.length;
  const end = text.indexOf(BT, start);
  if (end < 0) throw new Error('字面量没有闭合：' + name);
  return text.slice(start, end).trim();
}

const prompt = literal('DIGEST_PROMPT');
if (prompt.length < 300) throw new Error(`摘要提示词异常：只抽到 ${prompt.length} 字`);

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, prompt + '\n', 'utf8');
console.log(`已生成 ${path.relative(process.cwd(), OUT)}（${prompt.length} 字）`);
