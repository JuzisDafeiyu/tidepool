/**
 * 把旧栈的「记忆类提示词」抽成纯文本（与 build-persona.mjs 同理，逐字搬）。
 *
 * 两条源：
 *   - 记忆提取 `COMPANION_MEMORY_PROMPT`（companion.prompt.ts）
 *   - 记忆凝练 `REFLECTION_PROMPT`（reflection.prompt.ts，9.9 Reflection）
 *
 * 用法：node xi-plugins/tools/build-memory-prompt.mjs [--check]
 *   --check 只比对、不写（不一致 exit 1）。迁移期用它对账；切主删旧栈后本脚本一起删。
 */
import fs from 'node:fs';
import path from 'node:path';

const BT = String.fromCharCode(96);
const checkOnly = process.argv.includes('--check');

const jobs = [
  {
    src: 'src/prompts/companion.prompt.ts',
    name: 'COMPANION_MEMORY_PROMPT',
    out: 'xi-plugins/xi-memory/prompts/memory-extract.md',
    min: 500,
  },
  {
    src: 'src/prompts/reflection.prompt.ts',
    name: 'REFLECTION_PROMPT',
    out: 'xi-plugins/xi-memory/prompts/reflection.prompt.md',
    min: 300,
  },
];

function literal(text, name) {
  const marker = 'export const ' + name + ' = ' + BT;
  const at = text.indexOf(marker);
  if (at < 0) throw new Error('没有找到导出：' + name);
  const start = at + marker.length;
  const end = text.indexOf(BT, start);
  if (end < 0) throw new Error('字面量没有闭合：' + name);
  return text.slice(start, end).trim();
}

let drift = 0;
for (const job of jobs) {
  const srcPath = path.resolve(job.src);
  if (!fs.existsSync(srcPath)) {
    console.error(`❌ 旧栈模板不在了：${job.src}（切主后这是正常的，本脚本该删）`);
    drift += 1;
    continue;
  }
  const text = fs.readFileSync(srcPath, 'utf8');
  const prompt = literal(text, job.name);
  if (prompt.length < job.min) throw new Error(`${job.name} 只抽到 ${prompt.length} 字，可能抽取规则失效`);

  const outPath = path.resolve(job.out);
  const current = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8').trim() : null;
  if (current === prompt) {
    console.log(`✅ ${job.out}（${prompt.length} 字，一致）`);
    continue;
  }

  drift += 1;
  if (checkOnly) {
    console.log(`❌ ${job.out} 不一致：旧栈 ${prompt.length} 字 / 新栈 ${current === null ? '缺失' : `${current.length} 字`}`);
    continue;
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, prompt + '\n', 'utf8');
  console.log(`已生成 ${job.out}（${prompt.length} 字）`);
}

if (checkOnly && drift > 0) process.exit(1);