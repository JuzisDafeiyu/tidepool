// @ts-check
/**
 * 把自学笔记导出成 dsh 的「技能」（skill）。
 *
 * 为什么值得做：`learn_note` 写下的东西只有 `kb_search` 能查到——**她得先想起来去查**。
 * 而 dsh 的 skill 是**做题时自动带上的本领**（`ctx.skills` 解析、按需加载），
 * 所以同一条笔记，导出成 skill 之后她「做类似的事会自然照着来」。
 *
 * 格式（读 `dsh-skill-filesystem` 源码确认）：
 *   - 根目录：`<dshHome>/skills`（= `~/.dsh/skills`）
 *   - 两种形态：`<root>/<name>.md`（平铺）或 `<root>/<name>/SKILL.md`（目录包）
 *   - 名字必须是 **kebab-case**：`^[a-z0-9]+(?:-[a-z0-9]+)*$`
 *   - 解析 YAML frontmatter（`name` / `description` 是它认的字段）
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import { join, resolve, relative, isAbsolute } from 'node:path';

/** dsh 的技能根目录 */
export function skillRoot() {
  return join(os.homedir(), '.dsh', 'skills');
}

/** dsh 认的技能名格式（和 `dsh-skill` 的 `SKILL_NAME` 一致） */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * 清洗成合法的技能名。
 *
 * 中文转不了拼音（不引依赖），所以遇到非 ASCII 就丢掉——
 * 清洗完空了就返回空串，让调用方报错、请她重新起一个英文名。
 * @param {string} raw
 */
export function toSkillName(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  return SKILL_NAME.test(cleaned) ? cleaned : '';
}

/**
 * 把一篇笔记包成 SKILL.md 的内容（YAML frontmatter + 正文）。
 * @param {{name: string, description: string, body: string}} input
 */
export function buildSkillMarkdown(input) {
  const description = String(input.description ?? '').replace(/\s+/g, ' ').trim();
  const body = String(input.body ?? '').trim();
  // frontmatter 里不放换行（description 已经压成一行）
  return `---
name: ${input.name}
description: ${description}
---

${body}
`;
}

/**
 * 写一份技能。
 *
 * **默认不覆盖**：同名的已经存在就返回 `{ existed: true }`，
 * 由调用方决定要不要换名字——她学的东西不该悄悄盖掉旧的。
 *
 * @param {{name: string, description: string, body: string}} input
 * @param {{overwrite?: boolean, root?: string}} [options]
 */
export async function writeSkill(input, options = {}) {
  const name = toSkillName(input.name);
  if (!name) {
    throw new Error('技能名只能用「小写字母 / 数字 / 短横线」，比如 npm-mirror');
  }

  const root = options.root ?? skillRoot();
  const dir = resolve(root, name);
  // 防越界（name 已经过正则，这里再兜一层）
  const diff = relative(root, dir);
  if (diff.startsWith('..') || isAbsolute(diff)) throw new Error('非法技能名');

  const file = join(dir, 'SKILL.md');
  let existed = false;
  try {
    await fs.access(file);
    existed = true;
  } catch {
    /* 不存在，正常 */
  }

  if (existed && !options.overwrite) {
    return { name, file, existed: true };
  }

  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, buildSkillMarkdown({ ...input, name }), 'utf8');
  return { name, file, existed: false };
}

/** 列一下 `/skills` 里已经有哪些（平铺 .md 和目录包都算） */
export async function listSkills(root = skillRoot()) {
  /** @type {Array<{name: string, path: string, kind: 'flat'|'dir'}>} */
  const out = [];
  let entries = [];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    if (e.isDirectory()) {
      try {
        await fs.access(join(root, e.name, 'SKILL.md'));
        out.push({ name: e.name, path: join(root, e.name, 'SKILL.md'), kind: 'dir' });
      } catch {
        /* 不是技能目录 */
      }
    } else if (e.name.endsWith('.md')) {
      out.push({ name: e.name.replace(/\.md$/, ''), path: join(root, e.name), kind: 'flat' });
    }
  }
  return out;
}
