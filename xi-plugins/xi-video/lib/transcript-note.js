// @ts-check
/**
 * 「这些字从哪来」——把 `dsh-video-storyboard` 给的 transcript 元数据翻成人话。
 *
 * 为什么要有这一层：
 *   那个包的四级取字顺序（0.5.11 起）是
 *     `transcriptFile` → 站点 CC 字幕 → 容器内嵌字幕轨 → 本地 ASR。
 *   取字不归我们管，但「她知不知道这些字是抄字幕的还是听出来的」归我们——
 *   听错一句和抄错一句，她讲给人听时的底气不一样。
 *
 * 只报事实，不硬下结论：
 *   - 有字的范围取自有台词的格子（`cells[].text`），只是「有字到哪儿」，不等于「这段没人说话」；
 *   - 静音段本来就没字，所以**不**写「没覆盖」这种话（20261109 定）。
 */

/** 来源 → 人话（0.6.3 的 `source` 取值：subtitle / asr / file / no-key / no-audio / off …） */
const SOURCE_LABELS = {
  file: '外部给的转写',
  'file-empty': '外部转写（空的）',
  'file-failed': '外部转写（没读成）',
  asr: '听出来的（ASR）',
  'asr-empty': 'ASR 听了但没听出字',
  'asr-failed': 'ASR 没转成',
  'no-key': '没配听音服务',
  'no-audio': '这条片子没有音轨',
  off: '这次没取字',
};

/**
 * 秒 → `1:02:03` / `0:12`
 * @param {number} seconds
 * @returns {string}
 */
export function timecode(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/**
 * 来源的人话名字。
 * @param {{source?:string, model?:string}|null|undefined} transcript
 * @returns {string}
 */
export function labelOf(transcript) {
  const source = String(transcript?.source ?? '');
  const model = String(transcript?.model ?? '');

  if (source === 'subtitle') {
    // 0.7.1 起 model 会带 site-cc:<lang> / embedded，0.6.3 已经这么写了
    if (model.startsWith('site-cc')) {
      const lang = model.split(':')[1] ?? '';
      return lang ? `B站官方字幕（${lang}）` : 'B站官方字幕';
    }
    if (model === 'embedded') return '视频里的字幕轨';
    return '字幕';
  }
  return SOURCE_LABELS[source] ?? (source ? `转写（${source}）` : '不知道哪来的字');
}

/**
 * 有没有字可读。
 * @param {{source?:string, chars?:number}|null|undefined} transcript
 * @param {{text?:string}[]|null|undefined} cells
 * @returns {boolean}
 */
export function hasTranscriptText(transcript, cells) {
  const chars = Number(transcript?.chars ?? 0) || 0;
  if (chars > 0) return true;
  return (Array.isArray(cells) ? cells : []).some((cell) => String(cell?.text ?? '').trim());
}

/**
 * 拼一句「文字来源」。
 *
 * @param {{
 *   transcript?: {source?:string, model?:string, segments?:number, chars?:number}|null,
 *   window?: {from?:number, to?:number}|null,
 *   cells?: {t_start?:number, t_end?:number, text?:string}[]|null,
 * }} input
 * @returns {{line: string, label: string, hasText: boolean, from: number, to: number}}
 */
export function describeTranscript(input = {}) {
  const transcript = input.transcript ?? null;
  const cells = Array.isArray(input.cells) ? input.cells : [];
  const hasText = hasTranscriptText(transcript, cells);

  if (!transcript) {
    return { line: '【文字来源】没取到字（只看了画面）', label: '', hasText: false, from: 0, to: 0 };
  }

  const label = labelOf(transcript);
  const source = String(transcript.source ?? '');
  const chars = Number(transcript.chars ?? 0) || 0;
  const segments = Number(transcript.segments ?? 0) || 0;

  // 有字的范围：只算真有台词的格子；静音段不背这个锅。
  // 格子里的时间是**相对这一窗**的（pipeline 减过 winStart），要加回窗口起点，
  // 否则长片只看 60~135 秒时会写成「0:12–1:10」，读起来像片子开头。
  const offset = Number(input.window?.from ?? 0) || 0;
  const spans = cells
    .filter((cell) => String(cell?.text ?? '').trim())
    .map((cell) => /** @type {[number, number]} */ ([Number(cell.t_start) || 0, Number(cell.t_end) || 0]));
  const from = spans.length > 0 ? Math.min(...spans.map((span) => span[0])) + offset : 0;
  const to = spans.length > 0 ? Math.max(...spans.map((span) => span[1])) + offset : 0;

  if (!hasText) {
    /** 没字时的整句（`label` 里已经写了「没配听音服务」这类词，别再拼一遍） */
    const EMPTY_LINES = {
      'no-key': '没取到字（没配听音服务，只看了画面）',
      'no-audio': '没取到字（这条片子没有音轨）',
      off: '这次没取字（只看了画面）',
    };
    const line = EMPTY_LINES[source] ?? `没取到字（${label}，只看了画面）`;
    return { line: `【文字来源】${line}`, label, hasText: false, from: 0, to: 0 };
  }

  const detail = [`${chars} 字`, `${segments} 段`];
  if (spans.length > 0) detail.push(`有字的 ${timecode(from)}–${timecode(to)}`);
  return { line: `【文字来源】${label}（${detail.join(' / ')}）`, label, hasText: true, from, to };
}