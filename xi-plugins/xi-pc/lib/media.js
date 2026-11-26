// @ts-check
/**
 * 媒体键（等价搬自旧栈 `src/pc/media.ts`）：音量 / 播放键的**纯逻辑**部分。
 *
 * 真正发键的只有 `pc-agent.ps1` 的 `media` 分支（`keybd_event` 虚拟键）。
 * 为什么用虚拟键而不是 CoreAudio：不动输出设备、不改系统设置，
 * 最接近「人按一下键盘上的音量键」，而且不需要窗口焦点。
 */

/** @typedef {'volume_up'|'volume_down'|'mute'|'play_pause'|'next'|'prev'} PcMediaAction */

/** @type {PcMediaAction[]} */
export const PC_MEDIA_ACTIONS = ['volume_up', 'volume_down', 'mute', 'play_pause', 'next', 'prev'];

/** 音量键默认按几次（Windows 每级 2%，2 次 ≈ 4%） */
const DEFAULT_VOLUME_STEPS = 2;
/** 单次最多按几次（防她一口气把音量按到底） */
const MAX_STEPS = 10;

/**
 * 这次按几次。只有音量键支持多次；其他动作固定 1 次。
 * 越界夹紧：steps=0 → 1，steps=99 → 10。
 * @param {PcMediaAction} action
 * @param {number} [steps]
 */
export function mediaSteps(action, steps) {
  if (action !== 'volume_up' && action !== 'volume_down') return 1;

  const raw = typeof steps === 'number' && Number.isFinite(steps) ? Math.round(steps) : DEFAULT_VOLUME_STEPS;
  return Math.max(1, Math.min(MAX_STEPS, raw));
}

/**
 * 回给她的那句话：纯事实，不加工、不邀功
 * @param {PcMediaAction} action
 * @param {number} times
 */
export function mediaLabel(action, times) {
  switch (action) {
    case 'volume_up':
      return times > 1 ? `音量加了（按了 ${times} 次）` : '音量加了一格';
    case 'volume_down':
      return times > 1 ? `音量降了（按了 ${times} 次）` : '音量降了一格';
    case 'mute':
      return '静音了。';
    case 'play_pause':
      return '播放 / 暂停切了一下。';
    case 'next':
      return '切到下一首了。';
    default:
      return '切回上一首了。';
  }
}