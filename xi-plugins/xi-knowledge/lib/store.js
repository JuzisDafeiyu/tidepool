// @ts-check
/**
 * 本地知识库（等价搬自旧栈 src/knowledge/store.ts 的检索部分）
 *
 * 为什么要有：她卡在「铁镐要几个铁锭」这种问题上时，模型自己不一定记得准，
 * 每次上网查又慢又可能被限流。这里把资料落成本地 markdown，切块后走关键词检索，
 * 离线也能命中，联网不通时不像 web_search 那样直接失败。
 *
 * 目录约定：`<dir>/<库名>/<文件>.md`，库名当分组。
 *
 * 第一版只做关键词（旧栈还有向量通道，等嵌入服务接上再补）。
 */
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { embedTexts, cosine, KNOWLEDGE_EMBED_MODEL } from '../../xi-core/lib/embed.js';

/**
 * 只有语义分、没有字面命中的块，门槛要高得多。
 *
 * 语料一多，任何问题都能和某一页凑出 0.3~0.4 的余弦相似度（问「怎么给汽车换轮胎」
 * 也能挂到「交易」上）。字面命中说明真的提到了，语义命中必须更笃定才算数。
 */
const VECTOR_ONLY_MIN_SCORE = 0.45;

/** 单块最大字数（对齐嵌入模型窗口：块切太长，超出的等于没被索引） */
const MAX_CHUNK_CHARS = 480;

/**
 * 不值得进索引的小节：要么是给浏览器看的（视频/画廊），要么是版本变迁与数据表（历史/数据值）。
 * 留在库里只会把「铁镐要什么材料」挤到「熔炉·破坏」这种边角小节后面。
 */
const SKIP_SECTION = /^(视频|画廊|历史|漏洞|你知道吗|参见|导航|注释|参考|外部链接|音效|数据值|进度|成就|字幕|材质|模型|颜色|配方书|ID|引用|轶事|琐事|图集|另见)$/i;

/**
 * 常见虚词（中文二元组切出来的一堆废话）
 *
 * 这类词几乎每个页面都有，不剔掉的话「怎么给汽车换轮胎」也能命中「怪物怎么打才不亏」。
 * 只剔功能词，不动名词（钻石/铁镐这些是真正的检索词）。
 */
const STOP_TOKENS = new Set([
  '怎么', '什么', '哪些', '哪个', '多少', '可以', '需要', '如何', '为什', '么办',
  '是不', '不是', '有没', '没有', '会不', '能不', '还能', '东西', '一下', '时候',
  '现在', '这个', '那个', '这种', '我们', '你们', '他们', '自己', '一个', '怎样',
  '咋办', '干嘛', '干啥', '么做', '做好', '么用', '么打', '么挖', '么造', '么弄',
]);

/** 查询分词：英文/数字按词，中文按二元组（单字查询保留单字） */
export function tokenize(text) {
  const tokens = new Set();
  const lower = String(text ?? '').toLowerCase();

  for (const word of lower.match(/[a-z0-9_]{2,}/g) ?? []) tokens.add(word);

  const cjk = lower.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjk) {
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    for (let index = 0; index + 2 <= run.length; index += 1) tokens.add(run.slice(index, index + 2));
  }

  return [...tokens];
}

/** 去掉 wiki 转出来的噪音：空行压缩、引用行、导航残留 */
function cleanBody(lines) {
  const kept = lines
    .map((line) => line.trim())
    .filter((line) => line && !/^>?\s*\[?(编辑|edit)\]?$/i.test(line))
    .filter((line) => !/^[-=]{3,}$/.test(line));
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 按段落切到 MAX_CHUNK_CHARS 以内。
 * wiki 表格转出来的文本经常没有空行，一个「段落」能有几十万字，所以超长段落还要按字数硬切。
 */
function cutBody(body) {
  if (body.length <= MAX_CHUNK_CHARS) return [body];

  const pieces = [];
  let buffer = '';
  const flush = () => {
    if (buffer) pieces.push(buffer);
    buffer = '';
  };

  for (const paragraph of body.split(/\n{2,}/)) {
    if (!paragraph) continue;
    if (paragraph.length > MAX_CHUNK_CHARS) {
      flush();
      for (let start = 0; start < paragraph.length; start += MAX_CHUNK_CHARS) {
        pieces.push(paragraph.slice(start, start + MAX_CHUNK_CHARS));
      }
      continue;
    }
    if (buffer && buffer.length + paragraph.length + 2 > MAX_CHUNK_CHARS) flush();
    buffer = buffer ? `${buffer}\n\n${paragraph}` : paragraph;
  }
  flush();
  return pieces;
}

/** 中文占比极低 = 纯数据表（ID/英文名），留着只会稀释检索 */
function isDataDump(piece) {
  if (piece.length < 120) return false;
  const cjk = (piece.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return cjk / piece.length < 0.12;
}

/**
 * 递归列出某个目录下所有 .md（跳过 `_history` / `_trash` / 隐藏目录）。
 * 返回相对路径（含分类子目录，如 `软件/npm换源.md`）——分类是她自己分的，检索要能翻到。
 */
async function listMarkdown(dir, prefix = '') {
  const out = [];
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith('_') || e.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await listMarkdown(join(dir, e.name), rel)));
    else if (e.name.endsWith('.md')) out.push(rel);
  }
  return out;
}

/** 把一个 markdown 文件切成块 */
export function splitDocument(kb, file, raw) {
  const lines = String(raw).replace(/\r\n/g, '\n').split('\n');
  const title =
    (lines.find((line) => line.startsWith('# ')) ?? '').replace(/^#\s+/, '').trim() ||
    file.replace(/\.md$/i, '');

  const sections = [{ heading: '', body: [] }];
  for (const line of lines) {
    if (/^#{1,2}\s+/.test(line)) {
      sections.push({ heading: line.replace(/^#{1,2}\s+/, '').trim(), body: [] });
      continue;
    }
    if (/^#\s+/.test(line)) continue;
    sections.at(-1)?.body.push(line);
  }

  const chunks = [];
  let index = 0;
  for (const section of sections) {
    if (section.heading && SKIP_SECTION.test(section.heading)) continue;
    const body = cleanBody(section.body);
    if (!body) continue;
    for (const piece of cutBody(body)) {
      if (isDataDump(piece)) continue;
      chunks.push({
        id: `${kb}/${file.replace(/\.md$/i, '')}#${index}`,
        kb,
        title,
        section: section.heading || '概述',
        source: file,
        text: piece,
      });
      index += 1;
    }
  }
  return chunks;
}

/**
 * 关键词打分（中文按二元组、英文按词）。
 * 不引分词库：中文二元组召回够用，且完全离线、零依赖。
 * 分数 = 命中 token 数 / (有效 token 数 × 0.4)，标题/小节命中加权 2。
 */
export function keywordScores(chunks, query) {
  const scores = new Map();
  const allTokens = tokenize(query);
  if (allTokens.length === 0) return scores;

  const bodyCache = chunks.map((chunk) => ({
    chunk,
    head: `${chunk.title}·${chunk.section}`.toLowerCase(),
    body: chunk.text.toLowerCase(),
  }));

  // 简易 IDF：出现在超过 30% 块里的 token 视为噪声
  const limit = Math.max(2, Math.floor(bodyCache.length * 0.3));
  const tokens = allTokens.filter((token) => {
    if (STOP_TOKENS.has(token)) return false;
    let df = 0;
    for (const row of bodyCache) {
      if (row.body.includes(token) || row.head.includes(token)) {
        df += 1;
        if (df > limit) return false;
      }
    }
    return true;
  });

  const effective = tokens.length > 0 ? tokens : allTokens;
  const target = Math.max(3, effective.length * 0.4);

  for (const row of bodyCache) {
    let hits = 0;
    for (const token of effective) {
      if (row.head.includes(token)) hits += 2;
      else if (row.body.includes(token)) hits += 1;
    }
    if (hits === 0) continue;
    scores.set(row.chunk.id, Math.min(1, hits / target));
  }

  return scores;
}

export class KnowledgeStore {
  constructor(options) {
    this.options = options;
    this.dir = options.dir;
    this.chunks = [];
    this.kbs = [];
    /** 文档向量（懒加载；Ollama 没跑就是 null，关键词照常） */
    this.vectors = null;
    /** chunk.id → 在 this.chunks 里的下标 */
    this.indexById = new Map();
    this.vectorPromise = null;
    /** 正在加载（并发保护：两个 search 同时进来不能各扫一遍，否则互相清空 chunks） */
    this.loadPromise = null;
  }

  get size() {
    return this.chunks.length;
  }

  /**
   * 懒加载文档向量（Ollama 没跑就返回 null，静默降级成纯关键词）。
   * 分批 embed，每批 16 条，避免一次请求太大。
   */
  async ensureVectors() {
    if (this.vectors) return this.vectors;
    if (this.vectorPromise) return this.vectorPromise;

    this.vectorPromise = (async () => {
      try {
        if (this.chunks.length === 0) return null;
        const texts = this.chunks.map((chunk) => `${chunk.title}·${chunk.section}\n${chunk.text.slice(0, 400)}`);
        const vecs = [];
        for (let i = 0; i < texts.length; i += 16) {
          const batch = texts.slice(i, i + 16);
          const out = await embedTexts(batch, { model: KNOWLEDGE_EMBED_MODEL });
          if (!Array.isArray(out) || out.length !== batch.length) throw new Error('embed 数量不匹配');
          vecs.push(...out);
        }
        this.vectors = vecs;
        return vecs;
      } catch (error) {
        this.options.logger?.debug?.(`向量通道不可用（只走关键词）：${String(error)}`);
        return null;
      } finally {
        this.vectorPromise = null;
      }
    })();

    return this.vectorPromise;
  }

  /**
   * 扫目录下全部 markdown（每个子目录是一个库）。
   *
   * 并发保护：`load()` 开头会清空 `chunks`，两个 search 同时进来各扫一遍就会互相清空。
   * 同一次加载只跑一份，后来的等它。
   */
  async load() {
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = this.doLoad().finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  async doLoad() {
    this.chunks = [];
    this.kbs = [];
    let kbs = [];
    try {
      const entries = await fs.readdir(this.dir, { withFileTypes: true });
      kbs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('_')).map((e) => e.name);
    } catch {
      return 0;
    }

    for (const kb of kbs) {
      const kbDir = join(this.dir, kb);
      const files = await listMarkdown(kbDir);
      for (const rel of files) {
        const raw = await fs.readFile(join(kbDir, rel), 'utf8').catch(() => '');
        if (!raw) continue;
        this.chunks.push(...splitDocument(kb, rel, raw));
      }
      this.kbs.push(kb);
    }

    // id → 下标（向量补的时候要按位置取向量）+ 后台建向量（Ollama 没跑就静默降级）
    this.indexById = new Map(this.chunks.map((chunk, index) => [chunk.id, index]));
    this.vectors = null;
    void this.ensureVectors();
    return this.chunks.length;
  }

  /**
   * 混合检索：关键词优先，不够再补向量（同义召回）。
   *
   * 旧栈三条约束照搬：
   *   1. 关键词命中的更准，先占位；
   *   2. 向量只在「有关键词、且命中不够」时补；
   *   3. 只有语义分、没有字面命中的块，门槛 0.45（否则任何问题都能和某页凑出 0.3~0.4）。
   */
  async search(query, limit, kb) {
    if (this.chunks.length === 0) await this.load();
    const pool = kb ? this.chunks.filter((chunk) => chunk.kb === kb) : this.chunks;
    const topK = limit ?? this.options.topK ?? 5;
    const minScore = this.options.minScore ?? 0.15;

    const hits = [...keywordScores(pool, query).entries()]
      .filter(([, score]) => score >= minScore)
      .sort((a, b) => b[1] - a[1])
      .map(([id, score]) => ({ chunk: pool.find((item) => item.id === id), score }))
      .filter((hit) => hit.chunk);

    // 关键词命中不够 → 向量补（「搬家」也能找到「搬上楼」）
    if (hits.length < topK && String(query ?? '').trim()) {
      const vectors = await this.ensureVectors();
      if (vectors) {
        try {
          const [qvec] = await embedTexts([String(query).trim()], { model: KNOWLEDGE_EMBED_MODEL });
          if (qvec) {
            const seen = new Set(hits.map((hit) => hit.chunk.id));
            const extra = [];
            for (const chunk of pool) {
              if (seen.has(chunk.id)) continue;
              const index = this.indexById.get(chunk.id);
              if (index === undefined) continue;
              const score = cosine(qvec, vectors[index]);
              if (score >= VECTOR_ONLY_MIN_SCORE) extra.push({ chunk, score });
            }
            extra.sort((a, b) => b.score - a.score);
            hits.push(...extra);
          }
        } catch {
          /* Ollama 没跑：只给关键词结果，不挡 */
        }
      }
    }

    return hits.slice(0, topK).map((hit) => ({ ...hit.chunk, score: hit.score }));
  }

  /** 库名列表 */
  listKbs() {
    return [...this.kbs];
  }
}


