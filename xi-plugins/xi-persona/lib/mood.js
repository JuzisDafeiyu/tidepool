// @ts-check
/**
 * 心情状态机（从旧栈 `src/persona/mood.ts` 等价搬迁，只做「橘子私聊」能触发的那部分）。
 *
 * 只管两件事：
 *   - 活力（energy）0~100，日内回归基线
 *   - 情绪价（valence）-50~+50，事件驱动，半衰期回归 0
 * 以及两个慢变量：闷气（sulk）、难受（distress）。
 *
 * 规则全部是加减 + 半衰期回归，不做机器学习；数值永远不给模型看，只映射成人话。
 *
 * 第二批再搬：群聊入账（noteGroupEvent）、睡眠联动（noteSleepClaim 系列）、心情时间线（MoodLog）。
 * 依赖注入：isSleeping / isAlone / isOwnerBusy 三个「不算被冷落」的判定，先默认 false（第二批接真实现）。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { wordOfEnergy, wordOfValence, wordOfStickerWord } from './mood-words.js';

/** 数值边界：情绪价与活力都不许越界，免得「跳变」像变脸 */
const ENERGY_MIN = 0;
const ENERGY_MAX = 100;
const VALENCE_MIN = -50;
const VALENCE_MAX = 50;
/** 落盘合并写盘的等待时间 */
const WRITE_DEBOUNCE_MS = 800;
/** 时间钳制：一次时间跳跃里，惩罚类最多算这么多小时 */
const MAX_GAP_HOURS = 4;

/** 夹在区间内 */
export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** 指数回归：按半衰期往目标靠，永远不越过目标 */
export function approach(value, target, hours, halfLifeHours) {
  if (halfLifeHours <= 0) return target;
  const ratio = Math.pow(2, -hours / halfLifeHours);
  return target + (value - target) * ratio;
}

/** 默认状态：不累、不蔫、刚说过话 */
export function defaultState(now) {
  return {
    energy: 60,
    valence: 0,
    lastInteractionAt: now,
    lastForcedAt: 0,
    forcedCount: 0,
    sulk: 0,
    lastSulkAt: 0,
    sleepClaimAt: 0,
    distress: 0,
    lastDistressAt: 0,
    groupMoodDay: '',
    groupValenceDown: 0,
    groupValenceUp: 0,
    updatedAt: now,
  };
}

/** 是否处于免打扰时段（他大概在睡觉）；支持跨午夜；start===end 不启用 */
export function isInQuietHours(hour, start, end) {
  if (start === end) return false;
  if (start <= end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

/** 群聊一件事对应的入账强度（GROUP_SELF 5.4 那张表） */
function groupEventGains(settings, event) {
  switch (event) {
    case 'hostile':
      return { distress: settings.groupHostileDistress, valence: settings.groupHostileValence };
    case 'cold':
      return { distress: settings.groupColdDistress, valence: settings.groupColdValence };
    case 'ignored':
      return { distress: settings.groupIgnoredDistress, valence: 0 };
    case 'sad':
      return { distress: settings.sadNewsDistress, valence: 0 };
    case 'praise':
      return { distress: settings.groupPraiseDistress, valence: settings.groupPraiseValence };
    case 'reply':
      return { distress: settings.groupReplyDistress, valence: settings.groupReplyValence };
    case 'chat':
    default:
      return { distress: settings.groupChatDistress, valence: settings.groupChatValence };
  }
}

/** 本地日期（YYYY-MM-DD），群聊日累计跨天清零 */
function localDay(date) {
  const pad = (v) => String(v).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export class MoodService {
  constructor(settings, options = {}) {
    this.settings = settings;
    this.logger = options.logger ?? console;
    this.isSleeping = options.isSleeping ?? (() => false);
    this.isAlone = options.isAlone ?? (() => false);
    this.isOwnerBusy = options.isOwnerBusy ?? (() => false);
    /** 心情时间线（可空：没配就不记） */
    this.log = options.log ?? null;
    /** 群聊入账设置（群友打折 + 日封顶） */
    this.group = options.group ?? { factor: 1, dailyCapNeg: 0, dailyCapPos: 0 };
    /**
     * 心情「显著变化」回调（20261102：让她自己醒，不是被闹钟叫醒）。
     * 状态跨过阈值时叫一次，由上层决定要不要让她说点什么；冷却由这里做，避免刷屏。
     */
    this.onShift = options.onShift ?? null;
    this.lastShiftAt = 0;
    /**
     * 20261105（X8）：只读方法（snapshot / phrase / describe）每次都调 `drift()` 却把结果丢掉，
     * 基线永远停在旧的 `lastInteractionAt` 上 —— 同一段跳变被反复算出来，一天刷了 701 条
     * 「时间跳跃 27 小时」。这里记一笔「这段跳变已经提醒过」，同一段只报一次；
     * `drift()` 本身仍然不碰 `this.state`（上一版把它写回，直接炸了 4 条 mood-test）。
     */
    this.lastJumpWarnFrom = null;
    this.file = settings.stateFile;
    this.state = defaultState(Date.now());
    this.writeTimer = null;
    this.closed = false;
    /** init 完成前情绪操作一律 no-op：避免「事件先改了状态、init 又用旧文件覆盖回去」 */
    this.ready = false;
  }

  /** 读状态文件并合并（缺字段 / 非法值回默认） */
  async init() {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'));
      this.state = this.merge(parsed, Date.now());
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger.warn?.(`心情状态读不出来，按默认重建：${error instanceof Error ? error.message : error}`);
      }
      this.state = defaultState(Date.now());
    }
    this.ready = true;
  }

  tick(now = new Date()) {
    if (!this.settings.enabled || !this.ready) return;
    this.state = this.drift(this.state, now.getTime());
    this.requestWrite();
  }

  /** 他说了话、这一轮聊成了：活力与情绪都往上走一些 */
  noteInteraction(now = new Date()) {
    if (!this.settings.enabled || !this.ready) return;
    const at = now.getTime();
    const next = this.drift(this.state, at);
    next.energy = clamp(next.energy + this.settings.interactionEnergyGain, ENERGY_MIN, ENERGY_MAX);
    next.valence = clamp(next.valence + this.settings.interactionValenceGain, VALENCE_MIN, VALENCE_MAX);
    next.lastInteractionAt = at;
    this.state = next;
    this.requestWrite();
  }

  /** 被夸了：情绪价涨一点 */
  notePraise(now = new Date()) {
    if (!this.settings.enabled || !this.ready) return;
    const next = this.drift(this.state, now.getTime());
    const beforeValence = next.valence;
    next.valence = clamp(next.valence + this.settings.praiseValenceGain, VALENCE_MIN, VALENCE_MAX);
    this.state = next;
    this.requestWrite();
    this.record('praise', now, beforeValence);
  }

  /** 被硬逼着做事：嘴上照做，心里会蔫（AGENCY 2.2） */
  noteForced(reason = '', now = new Date()) {
    if (!this.settings.enabled || !this.ready) return;
    const at = now.getTime();
    const next = this.drift(this.state, at);
    const beforeValence = next.valence;
    next.energy = clamp(next.energy + this.settings.forcedEnergyHit, ENERGY_MIN, ENERGY_MAX);
    next.valence = clamp(next.valence + this.settings.forcedValenceHit, VALENCE_MIN, VALENCE_MAX);
    next.sulk = clamp(next.sulk + this.settings.forcedSulkHit, 0, 100);
    next.distress = clamp(next.distress + this.settings.ownerForcedDistress, 0, this.settings.distressMax);
    next.lastDistressAt = at;
    next.lastSulkAt = at;
    next.lastForcedAt = at;
    next.forcedCount += 1;
    this.state = next;
    this.requestWrite();
    this.record('forced', now, beforeValence, reason);
    this.logger.info?.(`被硬逼着做事，心情掉了：${this.describe()}${reason ? `（${reason}）` : ''}`);
  }

  /** 事情干砸了：会烦、会蔫，不是「降级路径已执行」 */
  noteFailure(now = new Date()) {
    if (!this.settings.enabled || !this.ready) return;
    const next = this.drift(this.state, now.getTime());
    const beforeValence = next.valence;
    next.valence = clamp(next.valence + this.settings.failureValenceHit, VALENCE_MIN, VALENCE_MAX);
    this.state = next;
    this.requestWrite();
    this.record('failure', now, beforeValence);
    this.maybeShift('failure');
  }

  /**
   * 一件「直接改动情绪」的事（挖到钻石开心、房子被炸心疼）。
   * 单次幅度夹 ±10：一件事不该让她翻天，大起大落靠反复发生堆出来。
   */
  noteImpact(delta, reason = '', now = new Date()) {
    if (!this.settings.enabled || !this.ready) return;
    if (!Number.isFinite(delta) || delta === 0) return;
    const step = clamp(delta, -10, 10);
    const next = this.drift(this.state, now.getTime());
    const beforeValence = next.valence;
    next.valence = clamp(next.valence + step, VALENCE_MIN, VALENCE_MAX);
    next.energy = clamp(next.energy + step * 0.5, ENERGY_MIN, ENERGY_MAX);
    this.state = next;
    this.requestWrite();
    this.record('impact', now, beforeValence, reason);
    this.logger.info?.(`情绪${step > 0 ? '↑' : '↓'}${Math.abs(step)}（现在 ${Math.round(next.valence)}）${reason ? `：${reason}` : ''}`);
  }

  /** 记一笔小闷气：他说睡了又冒出来等——心里记着，不追问 */
  noteSulk(reason = '', now = new Date()) {
    if (!this.settings.enabled || !this.ready) return;
    const at = now.getTime();
    const next = this.drift(this.state, at);
    const beforeValence = next.valence;
    next.sulk = clamp(next.sulk + this.settings.sulkHit, 0, 100);
    next.valence = clamp(next.valence - 4, VALENCE_MIN, VALENCE_MAX);
    next.lastSulkAt = at;
    this.state = next;
    this.requestWrite();
    this.record('sulk', now, beforeValence, reason);
    this.logger.info?.(`记了一笔小闷气（${Math.round(next.sulk)}）${reason ? `：${reason}` : ''}`);
    this.maybeShift('sulk');
  }

  /**
   * 他哄了：看哄得对不对。小闷气有诚意就消；中闷气消七成；气头上只消一半；
   * 敷衍不但不消，反而更气。
   */
  noteComfort(quality = 'sincere', now = new Date()) {
    if (!this.settings.enabled || !this.ready) return;
    if (this.state.sulk <= 0 && this.state.distress <= 0) return;
    const next = this.drift(this.state, now.getTime());
    const beforeValence = next.valence;

    if (quality === 'perfunctory') {
      next.sulk = clamp(next.sulk + 6, 0, 100);
      next.valence = clamp(next.valence - 3, VALENCE_MIN, VALENCE_MAX);
      next.lastSulkAt = now.getTime();
      this.state = next;
      this.requestWrite();
      this.record('comfort', now, beforeValence, 'perfunctory');
      this.logger.info?.(`他哄得很敷衍（${Math.round(next.sulk)}），她更气了`);
      return;
    }

    const head = next.sulk > 60;
    const ratio = next.sulk <= 30 ? 0 : head ? 0.5 : 0.3;
    next.sulk = clamp(next.sulk * ratio, 0, 100);
    next.sleepClaimAt = 0;
    next.distress = clamp(next.distress - this.settings.comfortDistressRelief, 0, this.settings.distressMax);
    next.valence = clamp(next.valence + (head ? 2 : 4), VALENCE_MIN, VALENCE_MAX);
    this.state = next;
    this.requestWrite();
    this.record('comfort', now, beforeValence, 'sincere');
    this.logger.info?.(
      head
        ? `他认真哄了，但还在气头上（${Math.round(next.sulk)}），得等一会儿`
        : `他哄到点上了，闷气消了${next.sulk > 0 ? `大半（还剩 ${Math.round(next.sulk)}）` : ''}`,
    );
  }

  /** 他说「睡了 / 马上睡」：先记下时间，之后还冒出来才算数 */
  noteSleepClaim(now = new Date()) {
    if (!this.settings.enabled || !this.ready) return;
    const next = this.drift(this.state, now.getTime());
    const beforeValence = next.valence;
    this.state = { ...next, sleepClaimAt: now.getTime() };
    this.requestWrite();
    // 这条不改变情绪，但「他说睡了」这个时间点本身有叙事价值（之后识破才有对照）
    this.record('sleep-claim', now, beforeValence);
  }

  /**
   * 他说过睡了之后又出现：记一笔闷气并清掉记号（一件事只说一次）。
   * 超过 3 小时就当换了新的一天，不再提。
   * @returns {boolean} 这次是不是真的「识破」了
   */
  noteActivityAfterSleepClaim(now = new Date()) {
    if (!this.settings.enabled || !this.ready) return false;
    const claimedAt = this.state.sleepClaimAt;
    if (!claimedAt) return false;

    if (now.getTime() - claimedAt > 3 * 3_600_000) {
      this.state = { ...this.state, sleepClaimAt: 0 };
      this.requestWrite();
      return false;
    }

    this.state = { ...this.state, sleepClaimAt: 0 };
    this.noteSulk('说睡了又冒出来', now);
    return true;
  }

  /** 记一笔难受（慢变量）：误判一次只是有点难受，几小时自己淡掉 */
  noteDistress(delta, reason = '', now = new Date()) {
    if (!this.settings.enabled || !this.ready) return;
    if (delta === 0) return;
    const at = now.getTime();
    const next = this.drift(this.state, at);
    const beforeValence = next.valence;
    next.distress = clamp(next.distress + delta, 0, this.settings.distressMax);
    if (delta > 0) next.lastDistressAt = at;
    this.state = next;
    this.requestWrite();
    this.record('distress', now, beforeValence, reason);
    this.logger.info?.(`记了一笔难受（${Math.round(next.distress)}）${reason ? `：${reason}` : ''}`);
    this.maybeShift('distress');
  }

  /**
   * 群聊里的一件事：按表入账。判不准的交慢变量（distress），几小时后自己淡掉；
   * 群友正向能消难受，但不能清闷气（闷气只有他哄才清）。橘子本人不打折、不封顶。
   */
  noteGroupEvent(event, fromOwner = false, now = new Date()) {
    if (!this.settings.enabled || !this.ready) return;
    const at = now.getTime();
    const next = this.drift(this.state, at);
    const beforeValence = next.valence;
    const table = groupEventGains(this.settings, event);
    const factor = fromOwner ? 1 : this.group.factor;
    const distressDelta = table.distress * factor;
    let valenceDelta = table.valence * factor;

    if (!fromOwner && valenceDelta !== 0) {
      const day = localDay(new Date(at));
      if (next.groupMoodDay !== day) {
        next.groupMoodDay = day;
        next.groupValenceDown = 0;
        next.groupValenceUp = 0;
      }
      if (valenceDelta < 0) {
        const remaining = Math.max(0, this.group.dailyCapNeg - next.groupValenceDown);
        const applied = Math.min(-valenceDelta, remaining);
        next.groupValenceDown += applied;
        valenceDelta = -applied;
      } else {
        const remaining = Math.max(0, this.group.dailyCapPos - next.groupValenceUp);
        const applied = Math.min(valenceDelta, remaining);
        next.groupValenceUp += applied;
        valenceDelta = applied;
      }
    }

    next.distress = clamp(next.distress + distressDelta, 0, this.settings.distressMax);
    next.valence = clamp(next.valence + valenceDelta, VALENCE_MIN, VALENCE_MAX);
    if (distressDelta > 0) next.lastDistressAt = at;
    this.state = next;
    this.requestWrite();
    this.record('group', now, beforeValence, fromOwner ? `${event}/owner` : event);
  }

  /**
   * 心情跨过阈值就叫一声（她自己「想说话」的那种时刻）。
   *
   * 三条触发（任意一条，且过了冷却）：
   *   - 闷气 ≥ shiftSulk（20）：心里记着点事，憋不住想说
   *   - 难受 ≥ shiftDistress（30）：真的不好受，想找人
   *   - 情绪价 ≤ shiftValence（-10）：整体低落
   *
   * 冷却默认 30 分钟：同一种情绪不能每隔几秒就「想说话一次」。
   * 只在一件事把状态**推过线**的时候叫，已经在线上不会重复叫（靠 lastShiftAt）。
   */
  maybeShift(reason) {
    if (!this.onShift || !this.settings.enabled || !this.ready) return;
    const now = Date.now();
    const cooldown = this.settings.shiftCooldownMs ?? 30 * 60_000;
    if (now - this.lastShiftAt < cooldown) return;
    const s = this.state;
    const hit =
      s.sulk >= (this.settings.shiftSulk ?? 20) ||
      s.distress >= (this.settings.shiftDistress ?? 30) ||
      s.valence <= (this.settings.shiftValence ?? -10);
    if (!hit) return;
    this.lastShiftAt = now;
    try {
      this.onShift({
        reason,
        snapshot: { energy: s.energy, valence: s.valence, sulk: s.sulk, distress: s.distress },
      });
    } catch {
      /* 回调出错不影响心情本身 */
    }
  }

  /** 落一条心情事件到时间线（delta 用 clamp 之后情绪价的实际差值，不是配置理论值） */
  record(kind, at, beforeValence, reason) {
    if (!this.log) return;
    this.log.append({
      at,
      kind,
      reason,
      delta: this.state.valence - beforeValence,
      after: { energy: this.state.energy, valence: this.state.valence, sulk: this.state.sulk, distress: this.state.distress },
    });
  }

  distressLevel() {
    if (!this.settings.enabled || !this.ready) return 0;
    return clamp(this.drift(this.state, Date.now()).distress, 0, this.settings.distressMax);
  }

  sulkLevel() {
    if (!this.settings.enabled || !this.ready) return 0;
    return clamp(this.drift(this.state, Date.now()).sulk, 0, 100);
  }

  /** 闷气对开口概率的乘性扣减：最多减半，只压不抬 */
  sulkFactor() {
    return 1 - (this.sulkLevel() / 100) * 0.5;
  }

  /** 当前是不是蔫着：蔫的时候没事找话会忍着 */
  isSullen() {
    if (!this.settings.enabled || !this.ready) return false;
    return this.state.valence <= -12 || this.state.energy <= 25;
  }

  snapshot(now = new Date()) {
    /*
     * `enabled` 是给桌宠用的（20261105）：只读快照在「心情没开」时返回全 0，
     * 桌宠拿到全 0 会画成一张面瘫脸（呼吸最慢 + 无表情）——它需要知道
     * 「这是真的 0」还是「心情这个功能没开」，好决定用中性脸。
     * 加一个字段不改任何既有调用方（它们只读 energy / valence / sulk / distress）。
     */
    if (!this.settings.enabled || !this.ready) return { enabled: false, energy: 0, valence: 0, sulk: 0, distress: 0 };
    const state = this.drift(this.state, now.getTime());
    return { enabled: true, energy: state.energy, valence: state.valence, sulk: state.sulk, distress: state.distress };
  }

  /** 拆成人话短语 */
  phrase(now = new Date()) {
    const state = this.drift(this.state, now.getTime());
    const energyWord = wordOfEnergy(state.energy);
    const valenceWord = wordOfValence(state.valence);
    return {
      energyWord,
      valenceWord,
      stickerWord: wordOfStickerWord(state.energy, state.valence),
      line: `【当前心情】活力：${energyWord}｜心情：${valenceWord}`,
    };
  }

  /** 心情的一句话，直接拼进上下文；关掉时返回空串 */
  describe(now = new Date()) {
    if (!this.settings.enabled || !this.ready) return '';
    const phrase = this.phrase(now);
    const state = this.drift(this.state, now.getTime());
    const lines = [`${phrase.line}（这是你此刻的状态，不是他说的；别把感受说成数字，也别刻意报告心情）`];

    if (state.sulk >= 30) {
      lines.push(
        '【心里那点事】他让你不痛快过（硬推你去干不想干的事 / 说睡了又冒出来）。' +
          '可以酸一句、话短一点、没那么顺着，也可以直接问他「你刚才那是什么意思」——要一个解释是应该的。' +
          '但不翻旧账、不通牒、不拿这件事当他欠你的账；他给了合理的解释（哪怕不完美）就翻篇。',
      );
    }

    if (state.distress >= 30) {
      lines.push(
        '【心里堵着】不是冲他生气，是难受（被人说了难听话 / 听到不好的事 / 没人接你的话）。' +
          '可以话少、低落一点，也可以说说自己不舒服；但别对他发火，也别把人家原话复述一遍。',
      );
    }

    return lines.join('\n');
  }

  /** 群聊版：只给状态，不给原因 */
  describeForGroup(now = new Date()) {
    if (!this.settings.enabled || !this.ready) return '';
    const phrase = this.phrase(now);
    return (
      `${phrase.line}（这是你此刻的状态，不是别人说的；别把感受说成数字，也别刻意报告心情）\n` +
      '【在群里】心情可以显出来（话少一点、蔫一点，或者比平时高兴），' +
      '但别解释为什么，也别把私聊里的事、他的事说出去。'
    );
  }

  /** 距上次心跳过了多久（分钟）——这次停机了多久 */
  downMinutes(now = new Date()) {
    const last = this.state.updatedAt;
    if (!Number.isFinite(last)) return 0;
    return Math.max(0, Math.floor((now.getTime() - last) / 60_000));
  }

  async close() {
    this.closed = true;
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    await this.persist();
    await this.log?.close();
  }

  /** 时间带来的变化：半衰期回归 + 被冷落惩罚 + 难受拖拽；时钟回拨钳制 */
  drift(state, at) {
    const from = Math.min(state.updatedAt, at);
    const hours = Math.max(0, (at - from) / 3_600_000);
    const next = { ...state, updatedAt: at };
    if (hours <= 0) return next;

    next.energy = approach(state.energy, this.settings.energyBaseline, hours, this.settings.energyHalfLifeHours);
    next.valence = approach(state.valence, 0, hours, this.settings.valenceHalfLifeHours);
    next.sulk = approach(state.sulk, 0, hours, this.settings.sulkHalfLifeHours);
    next.distress = approach(state.distress, 0, hours, this.settings.distressHalfLifeHours);

    const skipLonely =
      this.isSleeping() ||
      isInQuietHours(new Date(at).getHours(), this.settings.quietStartHour, this.settings.quietEndHour) ||
      this.isAlone(at) ||
      this.isOwnerBusy();

    if (skipLonely) {
      next.lastInteractionAt = at;
    } else {
      const idleTotal = (at - state.lastInteractionAt) / 3_600_000;
      if (idleTotal > MAX_GAP_HOURS) {
        next.lastInteractionAt = at - this.settings.lonelyAfterHours * 3_600_000;
        // 同一段跳变只报一次：基线没被任何「真的说话了」推进之前，反复读到的都是同一个来源
        if (this.lastJumpWarnFrom !== state.lastInteractionAt) {
          this.lastJumpWarnFrom = state.lastInteractionAt;
          this.logger.info?.(
            `时间跳跃 ${Math.round(idleTotal)} 小时（断电 / 关机？）：按 ${MAX_GAP_HOURS} 小时计，不按 ${Math.round(idleTotal)} 小时惩罚情绪`,
          );
        }
      }
      const idleHours = Math.max(0, Math.min(idleTotal, MAX_GAP_HOURS) - this.settings.lonelyAfterHours);
      if (idleHours > 0) {
        next.energy = clamp(next.energy - this.settings.lonelyEnergyPerHour * idleHours, ENERGY_MIN, ENERGY_MAX);
        next.valence = clamp(next.valence - this.settings.lonelyValencePerHour * idleHours, VALENCE_MIN, VALENCE_MAX);
      }
    }

    if (state.distress > this.settings.distressDragAbove) {
      const penaltyHours = Math.min(hours, MAX_GAP_HOURS);
      next.valence = clamp(next.valence - this.settings.distressValenceDrag * penaltyHours, VALENCE_MIN, VALENCE_MAX);
      next.energy = clamp(next.energy - this.settings.distressEnergyDrag * penaltyHours, ENERGY_MIN, ENERGY_MAX);
    }

    return next;
  }

  /** 合并读到的旧状态，缺字段 / 非法值回默认 */
  merge(parsed, now) {
    const base = defaultState(now);
    const num = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
    return {
      energy: clamp(num(parsed.energy, base.energy), ENERGY_MIN, ENERGY_MAX),
      valence: clamp(num(parsed.valence, base.valence), VALENCE_MIN, VALENCE_MAX),
      lastInteractionAt: num(parsed.lastInteractionAt, base.lastInteractionAt),
      lastForcedAt: num(parsed.lastForcedAt, 0),
      forcedCount: Math.max(0, num(parsed.forcedCount, 0)),
      sulk: clamp(num(parsed.sulk, 0), 0, 100),
      lastSulkAt: num(parsed.lastSulkAt, 0),
      sleepClaimAt: num(parsed.sleepClaimAt, 0),
      distress: clamp(num(parsed.distress, 0), 0, this.settings.distressMax),
      lastDistressAt: num(parsed.lastDistressAt, 0),
      groupMoodDay: typeof parsed.groupMoodDay === 'string' ? parsed.groupMoodDay : '',
      groupValenceDown: Math.max(0, num(parsed.groupValenceDown, 0)),
      groupValenceUp: Math.max(0, num(parsed.groupValenceUp, 0)),
      updatedAt: num(parsed.updatedAt, now),
    };
  }

  requestWrite() {
    if (this.closed || this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      void this.persist();
    }, WRITE_DEBOUNCE_MS);
    this.writeTimer.unref?.();
  }

  /** 原子写：tmp + rename，避免半截文件 */
  async persist() {
    if (!this.settings.enabled) return;
    try {
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      await rename(tmp, this.file);
    } catch (error) {
      this.logger.warn?.(`心情落盘失败：${error instanceof Error ? error.message : error}`);
    }
  }
}
