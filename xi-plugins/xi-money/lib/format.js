// @ts-check
/**
 * 金额的人话格式（口误防护，等价搬自旧栈 src/money/format.ts）
 *
 * 起因：`money_balance` 返回「这周 token 额度 70.00」，她念成了「额度七块」——
 * 把「70」当成「7」。数字容易念错，中文读法（「七十元」）不会。
 *
 * 所以**整数元用中文读法**（七十元 / 一百元 / 一百二十元），带角分的才退回数字
 * （`70.50 元`），因为中文角分（「七十元五角」）反而更绕。
 */
const DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

/** 分 → 「七十元」/「一百二十元」/「70.50 元」/「0 元」 */
export function yuanChinese(fen) {
  const yuan = Number(fen) / 100;
  if (!Number.isFinite(yuan) || yuan <= 0) return '0 元';
  if (!Number.isInteger(yuan) || yuan > 9999) return `${yuan.toFixed(2)} 元`;
  return `${intToChinese(Math.round(yuan))}元`;
}

/** 0~9999 整数 → 中文（0 → 「零」，10 → 「十」，11 → 「十一」，105 → 「一百零五」） */
function intToChinese(n) {
  if (n === 0) return '零';

  const q = Math.floor(n / 1000) % 10; // 千
  const b = Math.floor(n / 100) % 10; // 百
  const s = Math.floor(n / 10) % 10; // 十
  const g = n % 10; // 个

  let out = '';
  if (q) out += DIGITS[q] + '千';
  if (b) out += DIGITS[b] + '百';
  else if (out && (s || g)) out += '零'; // 百位空、后面有数 → 补零

  if (s) {
    if (s === 1 && !out) out += '十'; // 「十」不写「一十」
    else out += DIGITS[s] + '十';
  } else if (out && g) out += '零'; // 十位空、有个位 → 补零

  if (g) out += DIGITS[g];
  return out;
}
