// @ts-check
/**
 * Steam 库存的权限门（纯函数，抽出来是为了不依赖 schemastery / 宿主，单测能直接跑）。
 *
 * 旧栈把 `steam_library` 放在 `OWNER_ONLY_TOOLS` 里、前缀 `steam_` 也算敏感：
 * 群里 / 陌生人不给查。这里用同一套口径，只是把「拒绝」写成一句人话。
 */

/**
 * @param {string} sessionId 调工具那轮的会话 id（agent.session.id）
 * @param {{ ownerQq?: number, scope?: string }} [options]
 * @returns {string|null} 拒绝理由；null = 放行
 */
export function steamToolDenial(sessionId, options = {}) {
  const id = String(sessionId ?? '').trim();
  const scope = String(options.scope ?? '');
  const ownerQq = Number(options.ownerQq ?? 0) || 0;

  if (!id) return '这条会话我认不出来，Steam 库存只在私聊里查。';

  // 群：不翻他的游戏库（旧栈 OWNER_ONLY）
  if (id.startsWith('group:') || id.startsWith('xi-group-') || scope.startsWith('group')) {
    return '群里不翻他的游戏库哦——私聊里问我。';
  }

  // 私聊：认 QQ 号，只放他一个
  if (id.startsWith('private:')) {
    const raw = id.slice('private:'.length).split(':')[0];
    const qq = Number(raw);
    if (ownerQq > 0 && Number.isFinite(qq) && qq !== ownerQq) {
      return 'Steam 库是橘子的，别人问我就说查不到。';
    }
    return null;
  }

  // 其余是 dsh UI 里他自己开的会话（宿主分配 id）——本机桌面才能用，放行
  return null;
}