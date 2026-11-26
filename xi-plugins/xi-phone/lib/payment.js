// @ts-check
/**
 * 付款硬拦（照旧栈 `src/phone/tools.ts` 的 `looksLikePayment` 等价搬迁）。
 *
 * 认得很宽：确认支付 / 立即付款 / 提交订单 / 输入支付密码 / 指纹·面容·免密支付。
 * 「提交订单」也算——下单就不可逆了，同样要先过账。
 * 宁可多拦一次（她多问一句），也不能让钱在她不知道的情况下出去。
 *
 * 新栈的钱包「花钱过账」还没搬（旧栈 `money/spend.ts`），所以 v1 一律拦下，
 * 由她先跟橘子说清楚；等花钱那套搬来再接回 5 分钟窗口。
 */

const PAYMENT_PATTERN =
  /(确认支付|立即支付|去支付|确认付款|立即付款|提交订单|确认下单|输入支付密码|指纹支付|面容支付|免密支付)/;

/**
 * @param {{elements?: Array<{text?:string, desc?:string}>} | null | undefined} screen
 * @returns {boolean}
 */
export function looksLikePayment(screen) {
  if (!screen?.elements) return false;
  const text = screen.elements.map((el) => `${el.text ?? ''} ${el.desc ?? ''}`).join(' ');
  return PAYMENT_PATTERN.test(text);
}