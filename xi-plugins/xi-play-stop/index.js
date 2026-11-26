// @ts-check
/**
 * xi-play-stop —— 「他喊了别玩，就真停」的共用那一小块（20261107 从杀戮尖塔抽出来）。
 *
 * 为什么要共用：三个游戏包（杀戮尖塔 / 星露谷 / 我的世界）各写一份「读标记」的话，
 * 以后加新游戏又得抄一遍；而且谁改了文件名，另外两个不知道。
 *
 * 为什么用盘上的文件而不是内存里的开关：
 *   他的消息在宿主里是**排队（steer）**进来的，不会打断正在跑的一轮 agent。
 *   她一轮里连着几步工具调用时，内存里的开关要等这一轮读完消息才翻；
 *   落成文件是**收到消息的当下**就生效，工具每步一查就看得见。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 喊停标记的文件名（和 xi-dialog 写的是同一个） */
export const STOP_ALL_NAME = 'PLAY_STOP';

/**
 * 标记文件放哪：跟各游戏自己的急停文件同一个目录（`data/` 下）。
 * 传进来的 stopFile 可以是 `data/STS_STOP` 这种相对路径，也可以是绝对路径。
 * @param {string} stopFile
 * @returns {string}
 */
export function stopAllPath(stopFile) {
  const dir = path.dirname(String(stopFile ?? ''));
  return path.join(dir && dir !== '.' ? dir : 'data', STOP_ALL_NAME);
}

/**
 * 他是不是刚喊过停
 * @param {string} stopFile 该游戏自己的急停文件路径（用来定位 data 目录）
 * @returns {boolean}
 */
export function isPlayStopped(stopFile) {
  try {
    return fs.existsSync(stopAllPath(stopFile));
  } catch {
    return false;
  }
}

/** 清掉标记（他说「接着玩」时由调用方决定要不要清；一般 xi-dialog 已经做了） */
export function clearPlayStop(stopFile) {
  try {
    fs.unlinkSync(stopAllPath(stopFile));
    return true;
  } catch {
    return false;
  }
}