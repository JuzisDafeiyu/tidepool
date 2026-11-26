/**
 * 人格文案的「对账 / 迁移期重新抽取」工具。
 *
 * 现在的真源是 `xi-plugins/xi-persona-prompt/persona.md`（C3：人格源已搬进 xi-*，
 * 新栈运行时只读这个文件，不再依赖 `src/prompts/companion.prompt.ts`）。
 *
 * 本脚本只在**迁移期**还有用：旧栈 TS 模板还在、两边可能各改一处，
 * 用 `--check` 对账（默认）确认没有漂移；确实要拿旧栈内容覆盖新栈时用 `--write`。
 * 切主、删掉旧栈 `src/prompts/` 之后，本脚本连同对账一起删。
 *
 * 用法：
 *   node xi-plugins/tools/build-persona.mjs          对账（不一致 → exit 1）
 *   node xi-plugins/tools/build-persona.mjs --write  从旧栈重新抽一份写回 persona.md
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.resolve('src/prompts/companion.prompt.ts');
const OUT_DIR = path.resolve('xi-plugins/xi-persona-prompt');
const OUT = path.join(OUT_DIR, 'persona.md');
const write = process.argv.includes('--write');

/** 反引号（用 charCode 拼，避免本文件自己被模板串咬） */
const BT = String.fromCharCode(96);

const SECTION_MARK = (name) => `<!-- ---- ${name} ---- -->`;
const HEADER = '<!-- 人格真源：改人格就改这里（新栈运行时读这份）。迁移期若旧栈也改了，跑 node xi-plugins/tools/build-persona.mjs 对账 -->';
const ORDER = ['DEFAULT_BOT_APPEARANCE', 'STICKER_SECTION', 'IMAGE_SECTION', 'COMPANION_SYSTEM_PROMPT_TEMPLATE'];

/** 从旧栈 TS 取一个 `export const NAME = <反引号>...<反引号>;` 的字面量内容 */
function literal(text, name) {
  const marker = 'export const ' + name + ' = ' + BT;
  const at = text.indexOf(marker);
  if (at < 0) throw new Error('没有找到导出：' + name);
  const start = at + marker.length;
  const end = text.indexOf(BT, start);
  if (end < 0) throw new Error('字面量没有闭合：' + name);
  return text.slice(start, end);
}

/** 按 `<!-- ---- NAME ---- -->` 把 persona.md 切段 */
function sectionsOf(text) {
  const re = /<!--\s*----\s*([A-Z_]+)\s*----\s*-->/g;
  /** @type {Array<{name:string, at:number, end:number}>} */
  const marks = [];
  let m;
  while ((m = re.exec(text)) !== null) marks.push({ name: m[1], at: m.index, end: re.lastIndex });
  /** @type {Record<string,string>} */
  const out = {};
  marks.forEach((mark, index) => {
    const stop = index + 1 < marks.length ? marks[index + 1].at : text.length;
    out[mark.name] = text.slice(mark.end, stop).trim();
  });
  return out;
}

if (!fs.existsSync(SRC)) {
  console.error(`旧栈模板不在了：${SRC}`);
  console.error('（切主后这是正常的——本脚本那时该删；人格只改 persona.md）');
  process.exit(1);
}

const oldText = fs.readFileSync(SRC, 'utf8');
const currentSections = sectionsOf(fs.readFileSync(OUT, 'utf8'));

let drift = 0;
for (const name of ORDER) {
  const fromOld = literal(oldText, name).trim();
  const fromNew = currentSections[name] ?? '';
  if (fromOld === fromNew) continue;
  drift += 1;
  console.log(`❌ ${name} 不一致：旧栈 ${fromOld.length} 字 / persona.md ${fromNew.length} 字`);
  if (!write) {
    const a = fromOld.split('\n');
    const b = fromNew.split('\n');
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      if (a[i] !== b[i]) {
        console.log(`   第 ${i + 1} 行起分叉`);
        console.log(`   旧栈：${String(a[i] ?? '(无)').slice(0, 100)}`);
        console.log(`   新栈：${String(b[i] ?? '(无)').slice(0, 100)}`);
        break;
      }
    }
  }
}

const persona = currentSections.COMPANION_SYSTEM_PROMPT_TEMPLATE ?? '';
if (persona.length < 5000 && !write) {
  console.log(`❌ persona.md 的人格模板只 ${persona.length} 字，像是不完整`);
  drift += 1;
}

if (drift === 0) {
  console.log(`✅ 两边一致：外观 ${currentSections.DEFAULT_BOT_APPEARANCE?.length ?? 0} 字 / 人格模板 ${persona.length} 字`);
  console.log(`   占位符：${[...new Set(persona.match(/\{\{[A-Z_]+\}\}/g) ?? [])].join(' ')}`);
  process.exit(0);
}

if (!write) {
  console.log('\n不写回。确认要以旧栈为准时：node xi-plugins/tools/build-persona.mjs --write');
  process.exit(1);
}

const body = [
  HEADER,
  ...ORDER.flatMap((name) => [SECTION_MARK(name), literal(oldText, name).trim()]),
  '',
].join('\n');

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT, body, 'utf8');
console.log(`\n已从旧栈重新生成 ${path.relative(process.cwd(), OUT)}（${drift} 段被覆盖）`);