/**
 * 桌宠页面 ↔ 主进程的最小桥（21 号 §五 / §15.4）
 *
 * 页面是**只读**的：只暴露「往上报」和「收状态」两个方向，不给任何 Node 能力。
 * 用 .cjs 是因为本包 `type: module`，而沙箱化 preload 只支持 CommonJS。
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pet', {
  /** 往上报：'loaded' / 'error'（自检与日志用） */
  report: (kind, payload) => ipcRenderer.send('pet:report', { kind, payload }),
  /**
   * 收状态帧（第 3~5 步接 ws 后用：口型 / 眨眼 / 表情）
   * 现在先把通道留好，页面订阅了也收不到东西，不影响渲染。
   */
  onFrame: (callback) => {
    ipcRenderer.on('pet:frame', (_event, frame) => callback(frame));
  },
  /** 收界面提示（第 6 步：切「穿透 / 可拖动」时主进程说一句） */
  onUi: (callback) => {
    ipcRenderer.on('pet:ui', (_event, message) => callback(message));
  },
  /**
   * 收「被拎起来」状态（`{active:true/false}`）。
   *
   * 为什么要主进程告诉页面：窗口拖动用的是原生 `-webkit-app-region: drag`，
   * 那条路径**不产生任何 JS 事件**，页面自己没法知道正在被拖，
   * 只能由主进程监听窗口 `move` 事件反推。
   */
  onDrag: (callback) => {
    ipcRenderer.on('pet:drag', (_event, payload) => callback(payload));
  },
  /** 收「在走 / 停下」（`{active:true/false}`）：主进程漂移窗口时让页面摆腿 */
  onWalk: (callback) => {
    ipcRenderer.on('pet:walk', (_event, payload) => callback(payload));
  },
  /**
   * 反向：他点了她（第 8 步）。
   * 页面只管报「点了哪儿」，**要不要算进 mood、算不算太频繁全在汐侧**
   * （`Live2dPetServer` 的白名单 + 每秒 10 条、`Live2dInteract` 的 30 秒/5 分钟/20 次闸）。
   */
  poke: (part) => ipcRenderer.send('pet:poke', part),
  /**
   * 鼠标是不是正压在她身上。
   *
   * 主进程据此决定这个窗口「吃不吃鼠标」：压在她身上才吃（这样点得到、长按能拖），
   * 其余地方照旧穿透，不挡他点桌面。窗口默认是穿透的，不这样做 mousedown 根本到不了页面。
   */
  hover: (inside) => ipcRenderer.send('pet:hover', !!inside),
  /** 长按拖动：把**屏幕坐标**增量交给主进程挪窗口（页面坐标会随窗口移动漂，不能用） */
  dragMove: (delta) => ipcRenderer.send('pet:dragmove', delta),
  /** 右键她 → 主进程弹菜单（藏起来 / 自己走 / 换衣换色 / 退出） */
  contextMenu: () => ipcRenderer.send('pet:menu'),
});
