// @ts-check
/**
 * 知识库写入（等价搬自旧栈 src/knowledge/writer.ts，并加「分类子目录」）
 *
 * 目录约定：`<dir>/<库名>/<分类?>/<slug>.md`；库描述存 `<库>/_kb.json`。
 * - 改：先把旧文件备份到 `<库>/_history/`（保留修订历史）
 * - 删：移到 `<库>/_trash/`（软删，可恢复）
 * - 分类是**可选的**：她自己想归类就传一个名字，不传就放库根。
 *   不枚举分类、不建"分类清单"——一旦有清单就会长出"还有哪类没学"（AGENCY 1、5 章）。
 */
import fs from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

const KB_META = '_kb.json';
const HISTORY_DIR = '_history';
const TRASH_DIR = '_trash';
const RESERVED = new Set([KB_META, HISTORY_DIR, TRASH_DIR]);

/** 库名/分类名/文件名：只留字母数字 / 中文 / 下划线 / 短横线 */
function cleanName(name) {
  return String(name ?? '')
    .trim()
    .replace(/[^\w\u4e00-\u9fa5-]/g, '_')
    .slice(0, 40);
}

function cleanFile(file) {
  const base = String(file ?? '').replace(/\.md$/, '');
  return `${cleanName(base)}.md`;
}

/** 去掉 .md 后缀再清洗 */
function slug(title) {
  return cleanName(String(title ?? '').replace(/\.md$/i, '')) || 'note';
}

async function safeReaddir(dir) {
  return fs.readdir(dir, { withFileTypes: true }).catch(() => []);
}

async function exists(path) {
  return (await fs.stat(path).catch(() => null)) !== null;
}

/**
 * 递归列出某个目录下所有 .md（跳过 `_history` / `_trash` / 隐藏目录）。
 * 返回相对库根的路径（含分类子目录，用 `分类/文件.md` 表示）。
 */
async function listMarkdown(dir, prefix = '') {
  const out = [];
  for (const entry of await safeReaddir(dir)) {
    if (RESERVED.has(entry.name) || entry.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await listMarkdown(join(dir, entry.name), rel)));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(rel);
    }
  }
  return out;
}

export class KnowledgeWriter {
  constructor(options) {
    this.root = resolve(options.dir);
    this.logger = options.logger;
  }

  kbDir(kb) {
    return join(this.root, cleanName(kb));
  }

  /** 有哪些库（含描述、文件数） */
  async listKbs() {
    const result = [];
    for (const entry of await safeReaddir(this.root)) {
      if (RESERVED.has(entry.name) || entry.name.startsWith('.') || !entry.isDirectory()) continue;
      const meta = await this.readMeta(entry.name);
      const files = await listMarkdown(join(this.root, entry.name));
      result.push({ name: entry.name, desc: meta.desc, files: files.length });
    }
    return result;
  }

  /**
   * 某个库下的文件（递归含分类子目录，不含 _history / _trash）。
   * `category` 是从相对路径拆出来的分类（无分类时空串）。
   */
  async listFiles(kb) {
    const dir = this.kbDir(kb);
    const result = [];
    for (const rel of await listMarkdown(dir)) {
      const path = join(dir, rel);
      const info = await fs.stat(path).catch(() => null);
      const raw = await fs.readFile(path, 'utf8').catch(() => '');
      const title = /^#\s+(.+)$/m.exec(raw)?.[1]?.trim() ?? rel.replace(/\.md$/, '');
      const parts = rel.split('/');
      const file = parts.pop();
      result.push({
        kb,
        file,
        rel,
        category: parts.join('/'),
        title,
        updatedAt: info?.mtimeMs ?? 0,
      });
    }
    return result.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 建库（已存在就更新描述） */
  async createKb(name, desc) {
    const kb = cleanName(name);
    if (!kb) throw new Error('库名不能为空');
    const dir = this.kbDir(kb);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      join(dir, KB_META),
      JSON.stringify({ name: kb, desc, createdAt: Date.now() }, null, 2),
      'utf8',
    );
    this.logger?.info?.(`知识库建库：${kb}`);
  }

  /**
   * 新增一篇（同名覆盖前先备份）。
   * @param category 可选分类（一个层级，如「软件」）；不传就放库根。
   */
  async write(kb, title, text, category) {
    const cat = category ? cleanName(category) : '';
    const dir = cat ? join(this.kbDir(kb), cat) : this.kbDir(kb);
    await fs.mkdir(dir, { recursive: true });

    const file = `${slug(title)}.md`;
    const rel = cat ? `${cat}/${file}` : file;
    const path = join(this.kbDir(kb), rel);
    if (await exists(path)) await this.backup(kb, rel);

    await fs.writeFile(path, `# ${title}\n\n${String(text).trim()}\n`, 'utf8');
    this.logger?.info?.(`知识写入：${kb}/${rel}`);
    return { file, rel, category: cat };
  }

  /**
   * 改一篇（备份旧版 → 写新版）。
   * `rel` 是相对库根的路径（可能是 `分类/文件名.md`，也可能只是 `文件名.md`）。
   */
  async update(kb, rel, text, title) {
    const clean = String(rel).replace(/\\/g, '/');
    const path = join(this.kbDir(kb), clean);
    if (!(await exists(path))) throw new Error(`没有这篇：${kb}/${clean}`);
    await this.backup(kb, clean);

    const heading = title ? `# ${title}\n\n` : '';
    await fs.writeFile(path, `${heading}${String(text).trim()}\n`, 'utf8');
    this.logger?.info?.(`知识更新：${kb}/${clean}`);
    return clean;
  }

  /** 软删：移到 _trash（可恢复） */
  async remove(kb, rel) {
    const dir = this.kbDir(kb);
    const clean = String(rel).replace(/\\/g, '/');
    const from = join(dir, clean);
    if (!(await exists(from))) throw new Error(`没有这篇：${kb}/${clean}`);
    const trash = join(dir, TRASH_DIR);
    await fs.mkdir(trash, { recursive: true });
    // 保留分类层级：_trash/分类/文件名.<ts>.bak
    const flat = clean.replace(/\//g, '__');
    const to = join(trash, `${flat}.${Date.now()}.bak`);
    await fs.rename(from, to);
    this.logger?.info?.(`知识软删：${kb}/${clean} → ${TRASH_DIR}`);
    return to;
  }

  /** 读一篇全文 */
  async get(kb, rel) {
    return fs.readFile(join(this.kbDir(kb), String(rel).replace(/\\/g, '/')), 'utf8');
  }

  /** 备份到 `<库>/_history/`，保留分类层级 */
  async backup(kb, rel) {
    const dir = this.kbDir(kb);
    const history = join(dir, HISTORY_DIR);
    const flat = String(rel).replace(/\//g, '__');
    const target = join(history, `${flat}.${Date.now()}.bak`);
    await fs.mkdir(history, { recursive: true });
    await fs.rename(join(dir, rel), target).catch(async () => {
      // rename 失败（跨设备等）：退化成「复制」
      const raw = await fs.readFile(join(dir, rel), 'utf8').catch(() => '');
      if (raw) await fs.writeFile(target, raw, 'utf8');
    });
  }

  async readMeta(kb) {
    try {
      const raw = await fs.readFile(join(this.kbDir(kb), KB_META), 'utf8');
      const parsed = JSON.parse(raw);
      return { desc: typeof parsed?.desc === 'string' ? parsed.desc : '' };
    } catch {
      return { desc: '' };
    }
  }

  /** 给 UI/自检用：某库有哪些分类 */
  async listCategories(kb) {
    const files = await this.listFiles(kb);
    const cats = new Set();
    for (const item of files) {
      if (item.category) cats.add(item.category);
    }
    return [...cats].sort();
  }
}
