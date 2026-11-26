// @ts-check
/**
 * 取树诊断（照旧栈 `src/phone/dump-diag.ts` 等价搬迁）。
 *
 * 只记录，不改取树行为。默认关闭（`dumpDiag` 打开）。
 * 打开后每次 dump 追加一行 JSON 到 `<dataRoot>/phone/dump-diag-YYYYMMDD.jsonl`。
 *
 * 结局分类（查「为什么拿不到控件文字」全靠它）：
 *   ok / idle / no-file / timeout / error
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { dayKey } from './util.js';

/** 原始输出最多留多少字符（够看清是不是 idle 报错） */
const RAW_LIMIT = 240;

/**
 * @typedef {'ok'|'idle'|'no-file'|'timeout'|'error'} DumpOutcome
 *
 * @typedef {object} DumpDiagEntry
 * @property {number} at
 * @property {string} activity
 * @property {DumpOutcome} outcome
 * @property {number} elapsedMs
 * @property {number} timeoutMs
 * @property {string} raw
 * @property {number} xmlBytes
 * @property {number} nodes
 * @property {number} textNodes
 * @property {number} descNodes
 * @property {number} elements
 * @property {string} [error]
 */

/**
 * 造一条诊断记录（XML 只用来统计，不落全文）
 * @param {object} input
 * @param {string} input.activity
 * @param {number} input.timeoutMs
 * @param {number} input.elapsedMs
 * @param {string} input.raw
 * @param {string} input.xml
 * @param {number} input.elements
 * @param {boolean} [input.timedOut]
 * @param {string} [input.error]
 * @returns {DumpDiagEntry}
 */
export function buildDumpDiagEntry(input) {
  const xmlBytes = input.xml ? Buffer.byteLength(input.xml, 'utf8') : 0;
  const counted = countXmlNodes(input.xml);

  return {
    at: Date.now(),
    activity: input.activity || '未知',
    outcome: classifyDumpOutcome(input.raw, xmlBytes, input.timedOut === true),
    elapsedMs: input.elapsedMs,
    timeoutMs: input.timeoutMs,
    raw: input.raw.slice(0, RAW_LIMIT),
    xmlBytes,
    nodes: counted.nodes,
    textNodes: counted.text,
    descNodes: counted.desc,
    elements: input.elements,
    ...(input.error ? { error: input.error.slice(0, RAW_LIMIT) } : {}),
  };
}

/**
 * @param {string} raw
 * @param {number} xmlBytes
 * @param {boolean} timedOut
 * @returns {DumpOutcome}
 */
export function classifyDumpOutcome(raw, xmlBytes, timedOut) {
  if (xmlBytes > 0) return 'ok';
  if (timedOut) return 'timeout';
  if (/idle state/i.test(raw)) return 'idle';
  if (raw.trim().length > 0) return 'no-file';
  return 'error';
}

/**
 * 数 XML 里的节点与文字节点
 * @param {string} xml
 * @returns {{nodes:number,text:number,desc:number}}
 */
export function countXmlNodes(xml) {
  if (!xml) return { nodes: 0, text: 0, desc: 0 };

  return {
    nodes: xml.match(/<node\b/g)?.length ?? 0,
    text: xml.match(/\stext="[^"]+"/g)?.length ?? 0,
    desc: xml.match(/\scontent-desc="[^"]+"/g)?.length ?? 0,
  };
}

/**
 * 落一行诊断：写盘失败不影响取树，日志照打
 * @param {{info:(m:string)=>void}} logger
 * @param {DumpDiagEntry} entry
 * @param {string} dir
 * @returns {Promise<void>}
 */
export async function recordDumpDiag(logger, entry, dir) {
  try {
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, `dump-diag-${dayKey(entry.at)}.jsonl`), `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // 诊断写不进去就算了
  }

  const raw = entry.raw ? `｜原始输出「${entry.raw.replace(/\s+/g, ' ').slice(0, 80)}」` : '';
  const error = entry.error ? `｜异常「${entry.error.replace(/\s+/g, ' ').slice(0, 80)}」` : '';

  logger.info(
    `[dump 诊断] ${entry.activity} → ${entry.outcome}` +
      `｜耗时 ${entry.elapsedMs}ms / 超时 ${entry.timeoutMs}ms` +
      `｜XML ${entry.xmlBytes}B 节点 ${entry.nodes}（有文字 ${entry.textNodes} / 有描述 ${entry.descNodes}）` +
      `｜元素 ${entry.elements}${raw}${error}`,
  );
}