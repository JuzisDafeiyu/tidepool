// @ts-check
/**
 * UI 快照稳定性（照旧栈 `src/phone/stability.ts` 等价搬迁）。
 *
 * 不用「整屏完全静止」：uiautomator dump 自己会先等「界面静止」，
 * 小黑盒主页有自动播放的封面视频，这个条件永远满足不了，于是 dump 直接失败、整棵树被丢掉。
 *
 * 这里改成由我们判定稳定：前后两次元素快照一致就算稳定；视频 / 动画区域先从快照里排除。
 */

/** 动画 / 视频类控件：类名（parseUiXml 已去掉包名前缀） */
const ANIMATED_CLASS =
  /(VideoView|SurfaceView|TextureView|GLSurfaceView|PlayerView|AdView|Animator|Animation|Marquee|ProgressBar|SeekBar|Chronometer|Banner|Carousel)/i;

/** 动画 / 视频类控件：resource-id / content-desc 里常见的词 */
const ANIMATED_ID = /(video|player|cover|banner|advert|splash|animat|anim_|progress|seek|danmaku|praise)/i;

/**
 * `[x1,y1][x2,y2]` → 矩形；格式不对返回 null
 * @param {string} bounds
 * @returns {{x1:number,y1:number,x2:number,y2:number} | null}
 */
export function parseBounds(bounds) {
  const match = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(bounds);
  if (!match) return null;

  return { x1: Number(match[1]), y1: Number(match[2]), x2: Number(match[3]), y2: Number(match[4]) };
}

/**
 * 这个元素本身是不是视频 / 动画控件
 * @param {any} element
 * @returns {boolean}
 */
export function isAnimatedElement(element) {
  return (
    ANIMATED_CLASS.test(element.cls) ||
    ANIMATED_ID.test(element.id) ||
    ANIMATED_ID.test(element.desc)
  );
}

/**
 * 元素中心是否落在某块排除区域里
 * @param {any} element
 * @param {Array<{x1:number,y1:number,x2:number,y2:number}>} regions
 * @returns {boolean}
 */
export function isInsideRegion(element, regions) {
  if (regions.length === 0) return false;

  const rect = parseBounds(element.bounds);
  if (!rect) return false;

  const cx = (rect.x1 + rect.x2) / 2;
  const cy = (rect.y1 + rect.y2) / 2;
  return regions.some(
    (region) => cx >= region.x1 && cx <= region.x2 && cy >= region.y1 && cy <= region.y2,
  );
}

/**
 * 本次快照里需要排除的区域
 * = 显式配置的区域 + 自动识别到的视频 / 动画控件范围
 * @param {Array<any>} elements
 * @param {Array<{x1:number,y1:number,x2:number,y2:number}>} [explicit]
 * @returns {Array<{x1:number,y1:number,x2:number,y2:number}>}
 */
export function animatedRegions(elements, explicit = []) {
  const regions = [...explicit];
  for (const element of elements) {
    if (!isAnimatedElement(element)) continue;
    const rect = parseBounds(element.bounds);
    if (rect) regions.push(rect);
  }
  return regions;
}

/**
 * 元素快照签名：只保留会影响「界面是否变了」的属性
 * @param {Array<any>} elements
 * @param {Array<{x1:number,y1:number,x2:number,y2:number}>} [regions]
 * @returns {string}
 */
export function elementSignature(elements, regions = []) {
  return elements
    .filter((element) => !isAnimatedElement(element))
    .filter((element) => !isInsideRegion(element, regions))
    .slice()
    .sort((left, right) => {
      const a = `${left.bounds}|${left.text}|${left.desc}`;
      const b = `${right.bounds}|${right.text}|${right.desc}`;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map((element) =>
      [
        element.text,
        element.desc,
        element.id,
        element.cls,
        element.clickable ? 1 : 0,
        element.scrollable ? 1 : 0,
        element.editable ? 1 : 0,
        element.bounds,
      ].join('\u0001'),
    )
    .join('\u0002');
}

/**
 * 「同一屏」指纹（给盲点防重用）
 * @param {{packageName:string, activity:string, elements:Array<any>}} screen
 * @param {number} epoch
 * @returns {string}
 */
export function screenFingerprint(screen, epoch) {
  const regions = animatedRegions(screen.elements);
  const tokens = screen.elements
    .filter((element) => !isAnimatedElement(element))
    .filter((element) => !isInsideRegion(element, regions))
    .map((element) => {
      const label = (element.text || element.desc || element.id).trim();
      return label || `${element.cls}@${element.bounds}`;
    })
    .filter(Boolean)
    .slice(0, 20);

  return [screen.packageName, screen.activity, String(epoch), tokens.join('\u0002')].join('|');
}