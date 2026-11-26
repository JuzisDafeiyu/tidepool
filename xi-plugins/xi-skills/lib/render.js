// @ts-check
/**
 * 一条技能展开成「怎么做」（旧栈 renderSkill 的等价版，加了经验层）
 *
 * 为什么单独成文件：这段要能被离线单测直接 import，
 * 不能为了测一行字符串把整个插件（含 schemastery）拉起来。
 */

/**
 * @param {any} item
 * @returns {string}
 */
export function renderSkill(item) {
  const steps = (item.steps ?? [])
    .map((/** @type {string} */ step, /** @type {number} */ index) => `${index + 1}. ${step}`)
    .join('\n');

  const criteria = item.verify?.text
    ? `${item.successCriteria}（能看到「${item.verify.text}」才算成）`
    : item.successCriteria;

  const head = [
    `【${item.name}】`,
    item.source === 'taught' ? '（他教的）' : '',
    item.status === 'draft' ? '（草稿：还没真跑通，第一次跑通才算会）' : '',
  ].join('');

  return [
    head,
    `目标：${item.goal}`,
    `步骤：\n${steps}`,
    `做成什么样算成：${criteria}`,
    ...(item.lastNote ? [`上次：${item.lastNote}`] : []),
    `（编号 ${String(item.skillId).slice(0, 8)}，跑通 ${item.successCount} 次）`,
  ].join('\n');
}