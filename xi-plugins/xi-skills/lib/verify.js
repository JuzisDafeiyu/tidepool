// @ts-check
/**
 * 判据核对：她说「做成了」，先看她看到的对不对
 *
 * 只做**能核**的那部分（旧 UI 技能的 `expect` 走后一种验法，新栈没有屏幕可读）：
 *   - `verify.text`：她报的 evidence 里必须出现这段字；
 *   - `verify.absent`：这段字不该再出现。
 * 没填 verify 就照旧靠她认账——不逼她走一遍机器流程。
 */

/**
 * @param {any} item
 * @param {string} [evidence] 她看到的（一句原话）
 * @returns {string|null} 不给过的理由；null = 可以记成功
 */
export function checkEvidence(item, evidence) {
  const verify = item?.verify;
  if (!verify?.text && !verify?.absent) return null;

  const text = String(evidence ?? '').trim();
  if (!text) {
    const want = verify.text ? `「${verify.text}」` : `「${verify.absent}」不在了`;
    return `这条技能说好要看到 ${want} 才算成。把你看到的写一句（evidence），我再记。`;
  }
  if (verify.text && !text.includes(verify.text)) {
    return `判据是能看到「${verify.text}」，你说的里面没有。要么再看一眼，要么用 skill_fail 记没成。`;
  }
  if (verify.absent && text.includes(verify.absent)) {
    return `判据是「${verify.absent}」不该再出现，可你说它还写着。是不是没真做成？`;
  }
  return null;
}