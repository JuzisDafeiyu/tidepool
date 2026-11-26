/**
 * 大肥鱼渲染核心（canvas 2D，v1：只做 rot 变形器，warp 透传）
 *
 * 素材来自 Pal-AI-Lab/Coopanion 的 whale 形象包（作者声明不保留版权，
 * 形象 @上善无形 / @ZipZipPipe / @这个刀子真甜，冬装 @邦多利素世）。
 *
 * 与原作者渲染器（web/kit/rig.js，AGPL）的关系：**没有复制它的代码**，
 * 只依据它公开的 model.json 数据结构与自己的理解重写了一套：
 *   - parts：每部件一张 PNG，按 box(x,y,w,h) 画在 rig 空间
 *   - 变形器链：part.parent → … → body，逐层 rot（绕 pivot 旋转/缩放/平移）
 *   - warp 类型：结构层（headBack / headMid / headFeat / headFront）仍透传；
 *     会飘的四类（hairSway / bangsSway / skirt / tailBend）在 20261117 批次 B 里
 *     改成「横切片 + 根部钉住、越往下越摆」的简化网格变形（见 drawSway）
 *
 * 坐标系：rig 空间，x=128 在身体正下方，鞋底 y=256；
 * 主画稿像素用 U/V 换算：U(x)=128+(x-X0)*S, V(y)=256-(FEET-y)*S
 */

/** 脸纹理覆盖主画稿的这块矩形（1 texel = 1 主画稿像素） */
export const FACE = { x: 520, y: 578, w: 390, h: 252 };

/** 站姿下必须隐藏的坐姿部件（figure.js:663-665 用 alpha 切换） */
const HIDDEN_AT_REST = ['skirt_sit', 'waist_bow_sit_front'];

/** 嘴的垂直修正（主画稿像素，figure.js:296） */
const MOUTH_DY = { happy_mouth: 9, drag_mouth: 16, sleep_mouth: 4 };

/** 语义表情 → 眼睛精灵（neutral 走 paintOpenEye，不在此表）。
 * 20261105 橘子说爱心眼太怪、直接删掉：love 不再是一个表情，专心用这几张。
 */
const EYE_SPRITE = {
  happy: 'happy', sleep: 'sleep',
  surprised: 'surprised', dizzy: 'dizzy', drag: 'drag',
};

/** 语义表情 → 嘴精灵 */
const MOUTH = {
  neutral: 'neutral_mouth', happy: 'happy_mouth',
  sleepy: 'sleep_mouth', sleep: 'sleep_mouth', surprised: 'surprised_mouth',
  dizzy: 'dizzy_mouth', drag: 'drag_mouth',
};

const poly2 = (c, x) => c[0] * x * x + c[1] * x + c[2];

function loadImage(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error(src));
    img.src = src;
  });
}

/** 底包就是原版配色（`schemes/deepseek/` 不存在，贴图直接在 `tex/`） */
const BASE_SCHEME = 'deepseek';
const BASE_OUTFIT = 'maid';

/** 选服装：只有带 `parts` 的才算「换了一套衣服」，maid 是底包本身 */
function pickOutfit(model, id) {
  const list = Array.isArray(model.outfits) ? model.outfits : [];
  const hit = list.find((o) => String(o && o.id) === String(id));
  return hit && Array.isArray(hit.parts) && hit.parts.length ? hit : null;
}

/** 依次试，第一个载得出来的算数（配色的覆盖图不一定每个部件都有） */
async function loadFirst(paths) {
  for (const src of paths) {
    try {
      return await loadImage(src);
    } catch {
      /* 试下一个 */
    }
  }
  return null;
}

/**
 * 载入模型与贴图。
 * @param {string} base 模型目录（结尾带 /），如 'models/whale/'
 * @param {{scheme?: string, outfit?: string}} [look] 穿什么：8 套配色 × 3 套服装
 */
export async function loadWhale(base, look) {
  const model = await (await fetch(base + 'model.json')).json();
  const scheme = String((look && look.scheme) || BASE_SCHEME);
  const outfit = String((look && look.outfit) || BASE_OUTFIT);

  const outfitEntry = pickOutfit(model, outfit);
  const parts = outfitEntry ? outfitEntry.parts : model.parts;
  const pivots = { ...model.pivots, ...((outfitEntry && outfitEntry.pivots) || {}) };
  const schemeInfo = (model.schemes || []).find((s) => String(s && s.id) === scheme) || null;

  const { S, X0, FEET } = model.units;
  const U = (x) => 128 + (x - X0) * S;
  const V = (y) => 256 - (FEET - y) * S;

  const tex = {};
  const img = {};
  const missing = [];

  /** 部件贴图：有 `src`（服装自带）就用它，否则先找配色目录、再回落底包 */
  const texPaths = (name) =>
    scheme === BASE_SCHEME
      ? [base + 'tex/' + name + '.png']
      : [base + 'schemes/' + scheme + '/tex/' + name + '.png', base + 'tex/' + name + '.png'];

  const texNames = [...new Set(parts.map((p) => p.tex))];
  const eyeParts = ['ball', 'iris', 'hl', 'lash'];
  const featNames = [
    ...Object.keys(model.feat.sprites),
    ...['eyeL', 'eyeR'].flatMap((k) => eyeParts.map((n) => k + '_' + n)),
  ];
  const featPaths = (name) =>
    scheme === BASE_SCHEME
      ? [base + 'feat/' + name + '.png']
      : [base + 'schemes/' + scheme + '/feat/' + name + '.png', base + 'feat/' + name + '.png'];

  await Promise.all([
    ...texNames.map(async (name) => {
      const own = parts.find((p) => p.tex === name && p.src);
      const image = await loadFirst(own ? [base + own.src] : texPaths(name));
      if (image) tex[name] = image;
      else missing.push(own ? own.src : 'tex/' + name);
    }),
    ...featNames.map(async (name) => {
      const image = await loadFirst(featPaths(name));
      if (image) img[name] = image;
      else missing.push('feat/' + name);
    }),
  ]);

  return new WhaleFigure({ model, scheme, outfit, schemeInfo, parts, pivots, outfitEntry }, tex, img, missing, U, V);
}

export class WhaleFigure {
  /**
   * @param {{model: any, scheme: string, outfit: string, schemeInfo: any, parts: any[], pivots: any, outfitEntry: any}} meta
   * @param {Record<string, any>} tex
   * @param {Record<string, any>} img
   * @param {string[]} missing
   * @param {(x: number) => number} U
   * @param {(y: number) => number} V
   */
  constructor(meta, tex, img, missing, U, V) {
    this.model = meta.model;
    this.scheme = meta.scheme;
    this.outfit = meta.outfit;
    /** 现在穿的是什么（对外只说这两个字段） */
    this.look = { scheme: meta.scheme, outfit: meta.outfit };
    /** 眼睛高光：只有原版配色点了（`schemes[].eyeHighlights`），别的配色不点 */
    this.highlights = meta.schemeInfo ? Boolean(meta.schemeInfo.eyeHighlights) : true;
    /** 服装带来的额外变形器（围巾 / 兜帽绳 / 马尾）：只留 rot + gain */
    this.extraDefs = (meta.outfitEntry && meta.outfitEntry.deformers) || {};
    /** 这套衣服的部件表（maid 用底包，cape / crew 自带一整套） */
    this.partList = meta.parts;
    this.tex = tex;
    this.img = img;
    this.missing = missing;
    this.U = U;
    this.V = V;
    this.S = meta.model.units.S;

    this.PV = meta.pivots;
    this.deformers = this.buildDeformers();
    this.parts = this.buildParts();

    // 脸画布：五官每帧重绘到这里，再作为一个部件贴上去
    this.faceCv = document.createElement('canvas');
    this.faceCv.width = FACE.w;
    this.faceCv.height = FACE.h;
    this.fg = this.faceCv.getContext('2d');
    this.eyeCv = document.createElement('canvas');

    // 眼睑行程：上眼睑从闭到睁要走多远（figure.js:212-218 同款算法）
    this.EYE = {};
    for (const k of ['eyeL', 'eyeR']) {
      const e = this.model.feat.eyes[k];
      const x0 = e.ball[0];
      const x1 = e.ball[2];
      let h = 0;
      for (let x = x0 + 4; x < x1 - 4; x += 2) h = Math.max(h, poly2(e.rimFit, x) - poly2(e.lidFit, x));
      const cx = (e.iris[0] + e.iris[2]) / 2;
      this.EYE[k] = { ...e, travel: h + 2, cx, cy: poly2(e.lidFit, cx) };
    }
  }

  /** 变形器树：只保留 rot，warp 当作透传（不移动点） */
  buildDeformers() {
    const P = this.PV;
    const defs = {
      body: { kind: 'rot', pivot: P.body },
      waist: { kind: 'rot', parent: 'body', pivot: P.waist },
      armNear: { kind: 'rot', parent: 'waist', pivot: P.armNear },
      armFar: { kind: 'rot', parent: 'waist', pivot: P.armFar },
      tail: { kind: 'rot', parent: 'body', pivot: P.tail },
      neck: { kind: 'rot', parent: 'waist', pivot: P.neck },
      finNear: { kind: 'rot', parent: 'headMid', pivot: P.finNear },
      finFar: { kind: 'rot', parent: 'headBack', pivot: P.finFar },
      ahoge: { kind: 'rot', parent: 'headFront', pivot: P.ahoge },
      /*
       * 两条腿：原版是 warp（`hinge`，让大腿根留在裙子下面），本版改成
       * **rot 绕髋关节**——只为能走路。代价是大腿根会随摆动稍微转出裙边一点，
       * 换来的是不写 warp 也能迈步（`PV.legBack` / `PV.legFront` 就是髋的位置）。
       */
      legBack: { kind: 'rot', parent: 'body', pivot: P.legBack },
      legFront: { kind: 'rot', parent: 'body', pivot: P.legFront },
      // 以下仍是 warp，透传（保留 parent 关系，方便以后补 warp）
      skirt: { kind: 'warp', parent: 'body' },
      skirtSit: { kind: 'warp', parent: 'body' },
      tailBend: { kind: 'warp', parent: 'tail' },
      headBack: { kind: 'warp', parent: 'neck' },
      headMid: { kind: 'warp', parent: 'neck' },
      headFeat: { kind: 'warp', parent: 'neck' },
      headFront: { kind: 'warp', parent: 'neck' },
      hairSway: { kind: 'warp', parent: 'headBack' },
      bangsSway: { kind: 'warp', parent: 'headFront' },
      creases: { kind: 'warp', parent: 'headFeat' },
    };
    const brows = this.model.parts.find((p) => p.id === 'brows');
    if (brows) {
      // 两条眉毛各自的旋转枢轴（取眉毛两端中点，转成 rig 坐标）
      const BROWS = [
        { outer: [610, 559.5], inner: [703, 548.7] },
        { outer: [890, 560.8], inner: [837, 555.6] },
      ];
      BROWS.forEach((b, i) => {
        const mid = [
          this.U((b.outer[0] + b.inner[0]) / 2),
          this.V((b.outer[1] + b.inner[1]) / 2),
        ];
        defs['brow' + i] = { kind: 'rot', parent: 'headFeat', pivot: mid };
      });
    }
    /*
     * 服装带来的额外变形器（cape 的围巾 / 兜帽绳，crew 的马尾）。
     * 原版是 warp + gain，本版统一降成 rot：pivot 与 base 的 pivots 同坐标系（rig 空间），
     * 直接拿来用；gain 留到 render 里当摆动幅度。
     */
    for (const [id, d] of Object.entries(this.extraDefs)) {
      if (!d || !Array.isArray(d.pivot) || defs[id]) continue;
      defs[id] = { kind: 'rot', parent: d.parent, pivot: d.pivot, gain: Number(d.gain ?? 1) };
    }
    return defs;
  }

  buildParts() {
    const list = this.partList
      .filter((p) => !HIDDEN_AT_REST.includes(p.id))
      .map((p) => ({ ...p, parent: p.id === 'torso_up' ? 'waist' : p.parent }));

    // 五官层：z=9、挂在 headFeat 上，位置就是 FACE 矩形换算到 rig 空间
    list.push({
      id: 'faceFx',
      tex: '__faceFx',
      box: [this.U(FACE.x), this.V(FACE.y), FACE.w * this.S, FACE.h * this.S],
      z: 9,
      parent: 'headFeat',
    });

    return list.sort((a, b) => a.z - b.z);
  }

  /** 从部件往上收集 rot 变形器（最外层在前，用于 ctx.transform 依次调用） */
  chainOf(id) {
    const chain = [];
    for (let d = id; d; d = this.deformers[d] && this.deformers[d].parent) {
      const def = this.deformers[d];
      if (!def) break;
      if (def.kind === 'rot') chain.push(d);
    }
    return chain.reverse(); // body → … → part.parent
  }

  /** 绕 pivot 的旋转/缩放/平移，写成 canvas 变换 */
  static applyRot(ctx, pivot, s) {
    const a = ((s && s.a) || 0) * Math.PI / 180;
    const sx = s && s.sx !== undefined ? s.sx : (s && s.s !== undefined ? s.s : 1);
    const sy = s && s.sy !== undefined ? s.sy : (s && s.s !== undefined ? s.s : 1);
    ctx.translate(pivot[0] + (s.tx || 0), pivot[1] + (s.ty || 0));
    ctx.rotate(a);
    ctx.scale(sx, sy);
    ctx.translate(-pivot[0], -pivot[1]);
  }

  // ---------------------------------------------------------------- 脸

  /** 一整张画好的精灵（表情的眼/嘴）放回它在主画稿的位置 */
  drawSprite(g, name, opt) {
    const b = this.model.feat.sprites[name];
    const image = this.img[name];
    if (!b || !image) return;
    const o = opt || {};
    const cx = (b[0] + b[2]) / 2;
    const cy = (b[1] + b[3]) / 2;
    const s = o.s === undefined ? 1 : o.s;
    const sx = o.sx === undefined ? s : o.sx;
    const sy = o.sy === undefined ? s : o.sy;
    g.save();
    g.translate(cx - FACE.x, cy - FACE.y + (o.dy || 0));
    if (o.rot) g.rotate(o.rot);
    g.scale(sx, sy);
    g.drawImage(image, b[0] - cx, b[1] - cy, b[2] - b[0], b[3] - b[1]);
    g.restore();
  }

  /** 睁着的眼（可闭），复刻 figure.js 的 paintOpenEye：眼白 → 虹膜 → 高光 → 眼睑裁掉上部 → 睫毛 */
  paintOpenEye(k, open, ix, iy, glint, t) {
    const e = this.EYE[k];
    const bx0 = e.ball[0], by0 = e.ball[1], bx1 = e.ball[2], by1 = e.ball[3];
    const w = bx1 - bx0, h = by1 - by0;
    const cv = this.eyeCv;
    if (cv.width !== w + 40 || cv.height !== h + 40) { cv.width = w + 40; cv.height = h + 40; }
    const g = cv.getContext('2d');
    g.setTransform(1, 0, 0, 1, 20 - bx0, 20 - by0);
    g.clearRect(bx0 - 20, by0 - 20, w + 40, h + 40);
    g.globalCompositeOperation = 'source-over';
    if (this.img[k + '_ball']) g.drawImage(this.img[k + '_ball'], bx0, by0);
    g.globalCompositeOperation = 'source-atop';
    if (this.img[k + '_iris']) g.drawImage(this.img[k + '_iris'], e.iris[0] + ix, e.iris[1] + iy);

    const d = (1 - Math.max(0, Math.min(1, open))) * e.travel;
    const hlImg = this.highlights ? this.img[k + '_hl'] : null;
    if (hlImg && e.hl) {
      const gx = k === 'eyeL' ? 1 : 0.35;
      const cx = (e.hl[0] + e.hl[2]) / 2 + ix;
      let cy = (e.hl[1] + e.hl[3]) / 2 + iy;
      const lid = poly2(e.lidFit, Math.max(bx0, Math.min(bx1, cx))) + d + 2;
      if (cy - hlImg.height / 2 < lid) cy = Math.max(cy, Math.min(lid + hlImg.height / 2, (e.iris[1] + e.iris[3]) / 2 + iy));
      g.globalAlpha = 1;
      g.drawImage(hlImg, cx - hlImg.width / 2, cy - hlImg.height / 2);
      g.globalAlpha = 1;
      void gx;
    }
    if (glint > 0) {
      // 星星高光：贴在虹膜上，随 t 闪烁
      g.globalCompositeOperation = 'source-atop';
      const sc = k === 'eyeL' ? 1 : 0.6;
      const ic = [(e.iris[0] + e.iris[2]) / 2 + ix, (e.iris[1] + e.iris[3]) / 2 + iy];
      [[-0.16, -0.2, 24], [0.2, 0.2, 13]].forEach(([fx, fy, r], j) => {
        const R = r * glint * (0.8 + 0.3 * Math.sin(t * 7 + j * 2 + (k === 'eyeL' ? 0 : 1)));
        const ww = R * 0.28;
        const cx = ic[0] + fx * (e.iris[2] - e.iris[0]);
        const cy = ic[1] + fy * (e.iris[3] - e.iris[1]);
        g.save(); g.translate(cx, cy); g.scale(sc, 1);
        g.fillStyle = 'rgba(255,255,255,.95)';
        g.beginPath();
        g.moveTo(0, -R); g.quadraticCurveTo(ww, -ww, R, 0); g.quadraticCurveTo(ww, ww, 0, R);
        g.quadraticCurveTo(-ww, ww, -R, 0); g.quadraticCurveTo(-ww, -ww, 0, -R);
        g.fill(); g.restore();
      });
    }

    // 眼睑：把 lid 线以上擦掉（越闭擦得越多）
    g.globalCompositeOperation = 'destination-out';
    g.beginPath();
    g.moveTo(bx0 - 20, by0 - 20);
    for (let x = bx0 - 20; x <= bx1 + 20; x += 3) {
      g.lineTo(x, poly2(e.lidFit, Math.max(bx0, Math.min(bx1, x))) + d - 1);
    }
    g.lineTo(bx1 + 20, by0 - 20);
    g.closePath(); g.fill();
    g.globalCompositeOperation = 'source-over';

    this.fg.drawImage(cv, bx0 - 20 - FACE.x, by0 - 20 - FACE.y);

    // 睫毛跟着眼睑落下并压扁
    const L = e.lash;
    const sy = 0.55 + 0.45 * Math.max(0, Math.min(1, open));
    this.fg.save();
    this.fg.translate(e.cx - FACE.x, e.cy + d - FACE.y);
    this.fg.scale(1, sy);
    if (this.img[k + '_lash']) this.fg.drawImage(this.img[k + '_lash'], L[0] - e.cx, L[1] - e.cy);
    this.fg.restore();
  }

  /** 重画整张脸：眼睛（按表情）+ 嘴（按表情/说话开合） */
  paintFace(state, t) {
    const g = this.fg;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, FACE.w, FACE.h);

    const expr = state.expression || 'neutral';
    const open = state.blink === undefined ? 1 : state.blink;
    const look = state.look || [0, 0];
    const lx = Math.max(-6, Math.min(6, look[0] * 5));
    const ly = Math.max(-5, Math.min(5, look[1] * 4));

    ['eyeL', 'eyeR'].forEach((k) => {
      const spriteName = EYE_SPRITE[expr] && EYE_SPRITE[expr] + '_' + k;
      if (spriteName && this.img[spriteName]) {
        const squash = { sy: 1 - 0.85 * (1 - open) };
            this.drawSprite(g, spriteName, squash);
        return;
      }
      const gx = k === 'eyeL' ? 1 : 0.35;
      const ix = Math.max(-6 * gx, Math.min(6 * gx, lx * gx));
      const iy = Math.max(-3.5, Math.min(3.5, ly * 0.7));
      this.paintOpenEye(k, open, ix, iy, expr === 'happy' ? 0.5 : 0, t);
    });

    // 嘴：说话时把 happy 嘴上下拉开，否则用表情自己的
    const talk = state.talk || 0;
    const mName = MOUTH[expr] || 'neutral_mouth';
    if (talk > 0.12) {
      this.drawSprite(g, 'happy_mouth', { sy: 0.35 + 0.65 * talk, sx: 0.85 + 0.15 * talk, dy: MOUTH_DY.happy_mouth });
    } else if (this.img[mName]) {
      this.drawSprite(g, mName, { dy: MOUTH_DY[mName] || 0 });
    }
  }

  // ---------------------------------------------------------------- 画

  /**
   * 画一帧。
   * @param {CanvasRenderingContext2D} ctx
   * @param {object} state {breath, headAngle, bodyTilt, blink, expression, talk, look, scale, t}
   */
  render(ctx, state) {
    const t = state.t || 0;
    const breath = state.breath || 0;
    this.paintFace(state, t);

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);

    // 视口 → 画布：等比缩放并居中（桌宠窗口不是正方形，模型要居中不拉伸）
    const view = this.model.view;
    const scale = state.scale || 2;
    const vw = (view[2] - view[0]) * scale;
    const vh = (view[3] - view[1]) * scale;
    // offsetX：走路时整个画布内容横向位移（浏览器演示用；桌宠里走路由窗口 setPosition 实现）
    const ox = (ctx.canvas.width - vw) / 2 + (state.offsetX || 0) * scale;
    const oy = (ctx.canvas.height - vh) / 2;
    ctx.setTransform(scale, 0, 0, scale, ox - view[0] * scale, oy - view[1] * scale);

    // 这一帧的变形器状态
    const headA = (state.headAngle || 0) * 12;

    // 被拎起来（0~1）：手臂张开、身体微微后仰、腿并拢
    const drag = clamp01(state.drag);
    /*
     * 被拎着的时候要「挣扎」：手脚小幅来回蹬。
     * 20261105 橘子提的——原来只把手臂张成死姿势（`-drag*42`），拎着走一路都是那个固定角度，
     * 看着像被钉住了。这里在张开的基准上叠一条自己的正弦，手和腿反相，才像在乱蹬。
     */
    const flailPhase = t * 12; // 20261105：7.5 太慢，橘子说「手脚运动速度快一点」
    const armFlail = Math.sin(flailPhase) * 11 * drag;
    const legFlail = Math.sin(flailPhase + Math.PI) * 13 * drag;
    // 走路（0~1）：两条腿反相摆动 + 身体上下起伏 + 手臂反向摆
    const walk = clamp01(state.walk);
    const phase = state.walkPhase || 0;
    const legSwing = Math.sin(phase) * 15 * walk; // 度
    const armSwing = Math.sin(phase) * 9 * walk;
    const bob = Math.abs(Math.sin(phase)) * 1.4 * walk; // 竖直起伏（正值 = 下沉）

    const st = {
      body: {
        a: -(state.bodyTilt || 0) * 4 + drag * 5,
        sx: 1 + 0.006 * breath,
        sy: 1 - 0.012 * breath,
        ty: bob,
      },
      waist: { a: 0 },
      neck: { a: headA - drag * 4, ty: breath * 0.35 },
      // 被拎时手臂往上张（一正一负，绕各自的肩 pivot），走路时反向摆，拎着时再叠一下乱蹬
      armNear: { a: -drag * 42 + armSwing + armFlail },
      armFar: { a: drag * 42 - armSwing - armFlail },
      legBack: { a: legSwing + legFlail },
      legFront: { a: -legSwing - legFlail },
      tail: { a: Math.sin(t * 0.9) * 2 - drag * 6 },
      ahoge: { a: Math.sin(t * 2.1) * 2 + drag * 5 },
      finNear: { a: Math.sin(t * 1.4) * 1.5 + drag * 6 },
      finFar: { a: -Math.sin(t * 1.4) * 1.2 - drag * 6 },
      brow0: { a: exprBrow(state.expression) * 4 },
      brow1: { a: exprBrow(state.expression) * 4 },
    };

    // 服装自带的摇摆件（围巾 / 兜帽绳 / 马尾）：慢摆，幅度按 gain
    let swayIdx = 0;
    for (const [id, def] of Object.entries(this.extraDefs)) {
      if (!def || !this.deformers[id]) continue;
      if (!st[id]) st[id] = { a: Math.sin(t * 1.1 + swayIdx * 1.7) * (def.gain ?? 1) * 2 };
      swayIdx += 1;
    }

    /*
     * 批次 B：真会飘的那几处（这十个 warp 变形器以前全透传，所以头发裙摆一动不动）。
     * 只做「整块跟谁甩」这一层——根部钉住、越往下按二次曲线摆：
     *   hairSway   后发 / 侧发：慢、幅度大，身体一倾整片跟着偏
     *   bangsSway  刘海：快、幅度小
     *   skirt      裙摆：呼吸那点摆 + 走路时跟着腿甩
     *   tailBend   尾巴：接在 tail 的 rot 之后再弯一段弧
     * headBack / headMid / headFeat / headFront 是结构层（五官、头饰跟着头走），不摆。
     */
    const tilt = state.bodyTilt || 0;
    /** @type {Record<string, {dx: number, dy?: number}>} */
    const warps = {
      hairSway: {
        dx: Math.sin(t * 1.15) * 3.4 + tilt * 5 + drag * 4,
        dy: -Math.cos(t * 1.15) * 0.6,
      },
      bangsSway: { dx: Math.sin(t * 1.6 + 0.6) * 1.8 + tilt * 2 },
      skirt: { dx: Math.sin(t * 1.35) * 2.2 + Math.sin(phase) * 2.4 * walk },
      skirtSit: { dx: Math.sin(t * 1.35) * 1.4 },
      tailBend: { dx: Math.sin(t * 0.95 + 0.4) * 3.2, dy: -Math.cos(t * 0.95 + 0.4) * 0.8 },
    };

    for (const p of this.parts) {
      const image = p.id === 'faceFx' ? this.faceCv : this.tex[p.tex];
      if (!image) continue;
      ctx.save();
      const chain = this.chainOf(p.parent);
      for (const id of chain) {
        const def = this.deformers[id];
        WhaleFigure.applyRot(ctx, def.pivot, st[id]);
      }
      ctx.globalCompositeOperation = p.blend === 'multiply' ? 'multiply' : 'source-over';
      const w = warps[p.parent];
      if (w && (w.dx || w.dy)) this.drawSway(ctx, image, p, w);
      else ctx.drawImage(image, p.box[0], p.box[1], p.box[2], p.box[3]);
      ctx.restore();
    }
    ctx.restore();
  }

  /**
   * 网格变形（批次 B）：把一张图切成几条横切片，逐条按「上端不动、越往下越飘」的曲线平移。
   *
   * 为什么不用真网格 + 三角形：canvas 2D 没有便宜的多边形纹理，逐三角形 clip 会把
   * 400px 的窗子拖到掉帧。需要飘的部件（后发 / 刘海 / 裙摆 / 尾巴）都是「上面挂住、
   * 下面甩」的条状物，横切片 + 逐条平移就够像了；代价是褶皱本身不变形。
   *
   * @param {CanvasRenderingContext2D} ctx
   * @param {CanvasImageSource} image
   * @param {{box: number[], grid?: number[]}} part
   * @param {{dx: number, dy?: number}} sway 下端位移（rig 空间像素）
   */
  drawSway(ctx, image, part, sway) {
    const [bx, by, bw, bh] = part.box;
    const rows = Math.max(3, Math.min(10, Number(part.grid && part.grid[1]) || 6));
    const sh = bh / rows;
    // 贴图是整张画进 box 的（不是按 box 从图里裁），所以源坐标按图片自己的高来切
    const iw = image.width || 1;
    const ih = image.height || 1;
    const ish = ih / rows;
    for (let i = 0; i < rows; i += 1) {
      const t0 = i / rows;
      const t1 = (i + 1) / rows;
      const k = ((t0 + t1) / 2) ** 2; // 二次曲线：根部 0、末端 1
      const dx = sway.dx * k;
      const dy = (sway.dy || 0) * k;
      // 每片多画 0.6px，抗锯齿在切片之间容易留缝
      ctx.drawImage(image, 0, i * ish, iw, ish, bx + dx, by + i * sh + dy, bw, sh + 0.6);
    }
  }

  /**
   * 点击判定用：把「头顶 / 脖子 / 腰」三个世界高度换算成画布像素。
   *
   * 页面原来按画布高度的 45% / 75% 硬切三段，可她只占窗口的一部分，
   * 结果点下半身全落进「脸」（20261105 实机：点了十几下身子，日志里全是 face）。
   * 这里直接问模型自己的 pivot，缩放与居中跟 render() 里那套一致。
   *
   * @param {number} width 画布宽（device px）
   * @param {number} height 画布高（device px）
   * @param {number} scale 与 render 传的 scale 同一个
   */
  hitRegions(width, height, scale) {
    const view = this.model.view;
    const vh = (view[3] - view[1]) * scale;
    const oy = (height - vh) / 2;
    const toY = (worldY) => oy + (worldY - view[1]) * scale;
    const top = toY(view[1]);
    const neck = toY(this.PV.neck[1]);
    return {
      // 头顶到脖子这段里，上 55% 算「摸头」，剩下算「戳脸」
      headEnd: top + (neck - top) * 0.55,
      faceEnd: neck,
    };
  }
}

/** 夹到 0~1（状态字段可能是 undefined / 超出范围） */
function clamp01(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
}

/** 表情对眉毛的影响（正=上挑，负=下压） */
function exprBrow(expr) {
  if (expr === 'sad' || expr === 'sleep') return -0.6;
  if (expr === 'surprised') return 1;
  if (expr === 'happy') return 0.4;
  return 0;
}
