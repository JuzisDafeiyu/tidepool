// @ts-check
/**
 * 翻库的纯文本部分（等价搬自旧栈 `src/stickers/tools.ts` 的 `sticker_browse` 渲染段）
 *
 * 旧栈还会把候选图压成 data URI 一起递给她看（`browse.ts`，依赖 sharp + agent 的图片挂载）。
 * 新栈这两样都还没有——**这批先只给文字清单**，等图片域搬完再补「看图挑」。
 * 降级是安全的：她照样能按标签/编号挑，只是看不见画面。
 */

/**
 * 候选清单：`1. 编号前 8 位｜标签｜场景`
 * @param {Array<{id:string, tags?:string[], vibe?:string[], usage?:string, desc?:string}>} candidates
 * @param {string} [keyword]
 */
export function renderBrowseList(candidates, keyword) {
  const lines = candidates.map((item, index) => {
    const tags =
      (item.tags && item.tags.length > 0 ? item.tags.slice(0, 4) : (item.vibe ?? []).slice(0, 2)).join('、') || '—';
    const scene = String(item.usage ?? '').trim() || String(item.desc ?? '').trim().slice(0, 40) || '';
    return `${index + 1}. ${item.id.slice(0, 8)}｜${tags}${scene ? `｜${scene}` : ''}`;
  });
  const head = keyword ? `「${keyword}」这一类翻到 ${candidates.length} 张：` : `随手翻了 ${candidates.length} 张：`;
  const hint = '想发其中哪张，就在回复最后写 [表情:编号前 8 位]；懒得挑就写情绪词让系统抽。';
  return [head, ...lines, hint].join('\n');
}