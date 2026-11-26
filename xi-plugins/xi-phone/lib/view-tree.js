// @ts-check
/**
 * 从 `dumpsys activity <activity>` 的 View 层级里取元素（照旧栈 `src/phone/view-tree.ts` 等价搬迁）。
 *
 * 为什么需要这条兜底：
 *   uiautomator dump 会先等「界面静止」，小黑盒主页有自动播放的封面视频，
 *   这个等待永远不满足，dump 直接失败。dumpsys 的 View 层级不依赖 idle，
 *   能给出 class / resource-id / bounds / 可点击性，正好补上「拿不到树」这一档。
 *
 * 它没有文字（TextView 的正文不在 View.toString 里），所以：
 *   - 正常情况下仍然优先用 uiautomator 的树（有文字）；
 *   - 只有 uiautomator 拿不到时才用它，文字靠截图 / 视觉模型。
 */

/**
 * 一条 View 层级的解析结果
 * @typedef {object} ParsedView
 * @property {number} indent
 * @property {string} cls
 * @property {string} flags
 * @property {{x1:number,y1:number,x2:number,y2:number}} relative
 * @property {string} id
 */

/** View 行：`android.widget.TextView{1a2b3c VFED..C.. ........ 0,0-100,50 #7f0a0123 app:id/title}` */
const VIEW_LINE = /^(\s+)([\w.$]+)\{([0-9a-fA-F]+)\s+([^\s}]+)\s+(.*)\}$/;
/** `x1,y1-x2,y2` */
const BOUNDS = /(-?\d+),(-?\d+)-(-?\d+),(-?\d+)/;
/** 只需要这些信息：class、flags、bounds、符号 id */
const SYMBOLIC_ID = /(?:app|android):id\/([A-Za-z0-9_]+)/;

/**
 * 解析当前 Activity 的 View 层级
 * @param {string} dump `dumpsys activity <activity>` 的完整输出
 * @param {string} activity 当前前台 Activity（如 com.max.xiaoheihe/.MainActivity）
 * @param {number} width 截图真实宽度
 * @param {number} height 截图真实高度
 * @param {{maxElements: number, maxText: number}} limits
 * @returns {Array<any> | null}
 */
export function parseActivityViewHierarchy(dump, activity, width, height, limits) {
  const lines = dump.split(/\r?\n/);
  const start = findHierarchyStart(lines, activity);
  if (start < 0) return null;

  const firstView = lines.slice(start + 1).find((line) => line.trim());
  if (!firstView) return null;
  const baseIndent = firstView.length - firstView.trimStart().length;

  /** @type {Array<any>} */
  const elements = [];
  /** @type {Array<{indent:number,x:number,y:number}>} */
  const stack = [];

  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;

    const indent = line.length - line.trimStart().length;
    if (indent < baseIndent) break;

    const view = parseViewLine(line, indent);
    if (!view) continue;

    while (stack.length > 0 && stack[stack.length - 1].indent >= view.indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1] ?? { x: 0, y: 0 };
    const x1 = parent.x + view.relative.x1;
    const y1 = parent.y + view.relative.y1;
    const x2 = parent.x + view.relative.x2;
    const y2 = parent.y + view.relative.y2;
    stack.push({ indent: view.indent, x: x1, y: y1 });

    // G / I 的节点和它的子树都不可见
    if (view.flags[0] !== 'V') continue;
    if (x2 - x1 < 2 || y2 - y1 < 2) continue;

    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    if (cx < 0 || cx > width || cy < 0 || cy > height) continue;

    const clickable = view.flags[6] === 'C';
    const editable = /(EditText|AutoCompleteTextView)/i.test(view.cls);
    const scrollable = /(RecyclerView|ScrollView|ViewPager|ListView|GridView|NestedScrollView)/i.test(
      view.cls,
    );

    if (!clickable && !editable && !scrollable) continue;

    elements.push({
      index: 0,
      text: '',
      desc: '',
      hint: '',
      cls: shortClass(view.cls),
      id: view.id,
      x: Math.round(cx),
      y: Math.round(cy),
      bounds: `[${x1},${y1}][${x2},${y2}]`,
      clickable,
      scrollable,
      editable,
    });
  }

  if (elements.length === 0) return [];

  elements.sort((left, right) => left.y - right.y || left.x - right.x);
  return elements
    .slice(0, Math.max(1, limits.maxElements))
    .map((item, index) => ({ ...item, index: index + 1 }));
}

/**
 * 找到目标 Activity 的 `View Hierarchy:` 下一行
 * @param {string[]} lines
 * @param {string} activity
 * @returns {number}
 */
function findHierarchyStart(lines, activity) {
  const wantedPackage = activity.split('/')[0]?.trim() ?? '';
  const wantedClass = activity.split('/')[1]?.trim() ?? '';
  const wantedShort = wantedClass.split('.').pop() ?? '';

  let matchedActivity = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    const activityMatch = /^\s*ACTIVITY\s+(\S+)/.exec(line);
    if (activityMatch) {
      const component = activityMatch[1];
      const pkg = component.split('/')[0] ?? '';
      const cls = component.split('/')[1] ?? '';
      const clsShort = cls.split('.').pop() ?? '';
      matchedActivity =
        pkg === wantedPackage &&
        (cls === wantedClass || clsShort === wantedShort || `.${clsShort}` === wantedClass);
      continue;
    }

    if (matchedActivity && /^\s*View Hierarchy:\s*$/.test(line)) {
      return index;
    }
  }

  return -1;
}

/**
 * 解析单行 View；格式不符返回 null
 * @param {string} line
 * @param {number} indent
 * @returns {ParsedView | null}
 */
function parseViewLine(line, indent) {
  const match = VIEW_LINE.exec(line);
  if (!match) return null;

  const bounds = BOUNDS.exec(match[5]);
  if (!bounds) return null;

  const idMatch = SYMBOLIC_ID.exec(match[5]);
  return {
    indent,
    cls: match[2],
    flags: match[4],
    relative: {
      x1: Number(bounds[1]),
      y1: Number(bounds[2]),
      x2: Number(bounds[3]),
      y2: Number(bounds[4]),
    },
    id: idMatch ? idMatch[1] : '',
  };
}

/**
 * 去掉包名前缀，只留控件名
 * @param {string} cls
 * @returns {string}
 */
function shortClass(cls) {
  const parts = cls.split('.');
  return parts[parts.length - 1] || cls;
}