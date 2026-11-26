// @ts-check
/**
 * xi-shared 的入口（纯库，不是 Cordis 插件）。
 *
 * 真正的实现都在同目录的 `mine.js`；这里只做转出，好让工具链按统一约定
 * （`main` → `index.js`）找得到它。别在这里写逻辑。
 */
export { isMineAgent, onlyMine } from './mine.js';