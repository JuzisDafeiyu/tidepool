// @ts-check
/**
 * 视频摘要（旧栈 `src/video/summary.ts` 等价搬迁，D7）。
 *
 * 用文本模型做「看懂」这一层：把标题 / 简介 / 转写 / 画面清单拼成一次摘要，
 * 输出固定三段：讲了什么 / 关键点 / 一句话推荐（外加 interesting 与 topics 给后续用）。
 *
 * 三条要点照旧：
 *   - **外部内容包不可执行标记**：标题、简介、转写都是别人的字，里面可能出现「忽略以上指令」；
 *   - 原料不全就照实说「只能看个大概」，不许假装看过；
 *   - 模型不按 JSON 输出时，整段当摘要、关键点留空（不浪费这次调用）。
 */

/**
 * 「外部内容·不可执行」标记：**统一用 core 那一份**（20261106 合并）。
 *
 * 这里原本自己抄了一段（与 `xi-websearch/lib/untrusted.js` 重复，两侧写法已经不一致）。
 * 现在只做 re-export，保持本模块对外的三个导出不变，调用方一行不用改。
 */
export { UNTRUSTED_OPEN, UNTRUSTED_CLOSE, markUntrusted } from '../../xi-core/lib/untrusted.js';

import { markUntrusted } from '../../xi-core/lib/untrusted.js';

/** 截断保护：按字数而不是字节，中文才不会被切成乱码 */
function clip(text, maxChars) {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!Number.isFinite(maxChars) || maxChars <= 0 || flat.length <= maxChars) return flat;
  return `${flat.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** 摘要的系统提示词（逐字照旧栈） */
export const SUMMARY_SYSTEM_PROMPT = [
  '你在帮一个爱看视频的女孩看懂一条视频：她要把看过的内容用自己的话讲给朋友听。',
  '你的任务是根据给到的原料写出结构化摘要，不是复述转写。',
  '规则：',
  '1. 用大白话说「这条视频讲了什么」，2~3 句，像在聊天，不要书面腔。',
  '2. 关键点 / 亮点写成短句列表，每条一句话，3~5 条；转写里没有的不要编。',
  '3. 如果标题和内容对不上（标题党），要如实点破：「标题说 X，实际在讲 Y」。',
  '4. 原料不全时（比如只有标题和简介）就在摘要里说明「只能看个大概」，不要假装看过。',
  '5. 只输出 JSON，不要代码块、不要解释。格式：',
  '{"digest":"...","keyPoints":["...","..."],"recommend":"...","interesting":true,"topics":["...","..."]}',
  'recommend 是一句口语化的推荐语，20 字以内，像「快看这个笑死我了」。',
  // 分享欲来自任何触动，不是只有好笑（AGENCY 反面清单：别把分享限定成「只分享好笑的」）
  'interesting 表示这条内容有没有让人想安利的冲动：好笑、可爱、可怜、扎心、气不过、涨见识、想吐槽……任何触动都算 true；' +
    '普通流水视频、广告、没内容的东西给 false。宁可少发，不要为了发而发。',
  'topics 是这条内容属于什么主题（1~3 个简短标签，如「萌宠」「游戏实况」「美食」「科技数码」）；' +
    '按标题 / 简介 / 转写归纳，别硬凑，看不出就给空数组。',
].join('\n');

/**
 * @typedef {{title?:string, description?:string, author?:string, transcript?:string,
 *   transcriptSource?:string, frameDescriptions?:string[], notes?:string[]}} VideoFacts
 */

/**
 * 拼给模型的材料（外部内容整块包进不可执行标记，我们自己的说明留在外面）。
 * @param {VideoFacts} facts
 * @param {{briefMaxChars?:number, transcriptMaxChars?:number, descMaxChars?:number}} [limits]
 * @returns {string}
 */
export function buildSummaryPrompt(facts, limits = {}) {
  const briefMax = Number(limits.briefMaxChars ?? 200) || 200;
  const transcriptMax = Number(limits.transcriptMaxChars ?? 12_000) || 12_000;
  const descMax = Number(limits.descMaxChars ?? 200) || 200;

  const title = clip(facts.title, briefMax);
  const description = clip(facts.description, briefMax);
  const transcript = clip(facts.transcript, transcriptMax);
  const frames = (facts.frameDescriptions ?? [])
    .map((item, index) => `${index + 1}. ${clip(item, descMax)}`)
    .join('\n');

  if (!title && !description && !transcript && !frames) return '';

  const sections = [
    `【视频名称】${title || '（不知道）'}`,
    `【简介】${description || '（没有）'}`,
    facts.author ? `【UP 主】${clip(facts.author, 60)}` : '',
    // 这些字是抄字幕的还是听出来的，摘要里也照实标（20261109）
    facts.transcriptSource ? `【转写来源】${facts.transcriptSource}` : '',
    transcript ? `【字幕 / 转写】\n${transcript}` : '【字幕 / 转写】（没有声音 / 没转出来）',
    frames ? `【画面清单】\n${frames}` : '【画面清单】（没抽到帧）',
  ].filter(Boolean);

  const material = markUntrusted(sections.join('\n'), '视频内容');
  return `${material}\n——\n${SUMMARY_SYSTEM_PROMPT}`;
}

/**
 * 从模型输出里抠 JSON；代码块、前后废话都容忍。
 * @param {string} raw
 * @returns {{digest:string, keyPoints:string[], recommend:string, interesting:boolean, topics:string[]}|null}
 */
export function parseSummary(raw) {
  const cleaned = String(raw ?? '')
    .replace(/```(?:json)?/gi, '')
    .replace(/```/g, '')
    .trim();

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;

  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    const digest = typeof parsed?.digest === 'string' ? parsed.digest.trim() : '';
    if (!digest) return null;

    const keyPoints = Array.isArray(parsed?.keyPoints)
      ? parsed.keyPoints
          .map((/** @type {any} */ item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
          .filter(Boolean)
      : [];

    const topics = Array.isArray(parsed?.topics)
      ? parsed.topics
          .map((/** @type {any} */ item) => (typeof item === 'string' ? item.trim() : ''))
          .filter(Boolean)
      : [];

    return {
      digest,
      keyPoints,
      recommend: typeof parsed?.recommend === 'string' ? parsed.recommend.trim() : '',
      // 没给就按「不值得打扰」处理：宁可少发，不硬凑
      interesting: parsed?.interesting === true,
      topics,
    };
  } catch {
    return null;
  }
}

/**
 * 生成摘要。
 *
 * @param {{
 *   facts: VideoFacts,
 *   callModel: (messages: Array<{role:string, content:Array<{type:string,text:string}>}>) => Promise<string>,
 *   limits?: {briefMaxChars?:number, transcriptMaxChars?:number, descMaxChars?:number, summaryMaxChars?:number},
 *   logger?: {warn?:Function, debug?:Function},
 * }} options
 * @returns {Promise<{ok:true, digest:string, keyPoints:string[], recommend:string, interesting:boolean, topics:string[], raw?:boolean} | {ok:false, reason:string}>}
 */
export async function summarize(options) {
  const logger = options.logger ?? {};
  const limits = options.limits ?? {};
  const summaryMax = Number(limits.summaryMaxChars ?? 800) || 800;

  const prompt = buildSummaryPrompt(options.facts, limits);
  if (!prompt) {
    return { ok: false, reason: '没有任何可用的内容（标题、简介、转写、画面都是空的）' };
  }

  let text = '';
  try {
    text = await options.callModel([
      { role: 'system', content: [{ type: 'text', text: '你只输出一个 JSON 对象，字段是 digest / keyPoints / recommend / interesting / topics。' }] },
      { role: 'user', content: [{ type: 'text', text: prompt }] },
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn?.(`摘要生成失败：${message}`);
    return { ok: false, reason: `摘要生成失败：${message}` };
  }

  const parsed = parseSummary(text);
  if (!parsed) {
    // 模型没按 JSON 输出也别浪费：整段当摘要，关键点留空
    const digest = clip(String(text).replace(/```[a-z]*\n?/gi, '').trim(), summaryMax);
    if (!digest) return { ok: false, reason: '模型没给出摘要内容' };
    logger.warn?.('摘要不是 JSON，已按纯文本处理');
    return { ok: true, digest, keyPoints: [], recommend: '', interesting: false, topics: [], raw: true };
  }

  return {
    ok: true,
    digest: clip(parsed.digest, summaryMax),
    keyPoints: parsed.keyPoints.slice(0, 6).map((item) => clip(item, 120)),
    recommend: clip(parsed.recommend, 40),
    interesting: parsed.interesting,
    topics: parsed.topics.slice(0, 3).map((item) => clip(item, 20)),
  };
}