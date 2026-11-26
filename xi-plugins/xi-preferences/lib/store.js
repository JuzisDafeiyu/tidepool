// @ts-check
/**
 * 喜好档案（照旧栈 src/preferences/store.ts）
 *
 * 一处存「她喜欢什么 / 不感冒什么」：内容主题、游戏、音乐、活动、吃的……
 *
 * 设计口径（照抄旧栈）：
 *   - 分数 -100~100，正 = 喜欢，负 = 不感冒；只是她自己攒下来的印象，
 *     做提示词参照 + 她挑东西时的参照，**不做推荐任务、不做 KPI、没有配额**；
 *   - 会成长：两种信号（行为 / 她明说）都往上加；
 *   - 会漂移：超 `driftDays` 全体向 0 靠 `driftPercent`，防「被第一印象锁死」；
 *     `staleBoost` 打开时「这一周期没被碰过」的再额外掉一次，等于用进废退。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export const PREFERENCE_KINDS = ['topic', 'game', 'music', 'activity', 'food', 'other'];

export const KIND_LABELS = {
  topic: '内容',
  game: '游戏',
  music: '音乐',
  activity: '做的事',
  food: '吃的',
  other: '其他',
};

/** 话信号里判「这是不喜欢」的词（与旧栈 video/taste.ts 同口径） */
const NEGATIVE_RE = /讨厌|不喜欢|烦|不.?看|取关|不关注|没意思|腻/;

/** opinion 记忆里带类别的前缀 → 喜好类别 */
const OPINION_PREFIXES = [
  { prefix: '口味·', kind: 'topic' },
  { prefix: '游戏·', kind: 'game' },
  { prefix: '音乐·', kind: 'music' },
  { prefix: '活动·', kind: 'activity' },
  { prefix: '爱吃·', kind: 'food' },
];

const SCORE_MAX = 100;
const SCORE_MIN = -100;
/**
 * 分数到 1 才算「喜欢」；0 < 分数 < 1 只算「有点意思」。
 *
 * 为什么要这一层（橘子 20261106）：玩手机 / 玩游戏的涨幅故意很小（五分之一步），
 * 玩一两次不该让她在提示词里读成「我喜欢玩手机」——先挂着「有点意思」，
 * 连着玩几天才够格说喜欢。
 */
const MILD_MIN = 1;
const DAY_MS = 24 * 3_600_000;
const DATA_VERSION = 1;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round2 = (v) => Math.round(v * 100) / 100;

/** 本地日键（行为信号一天一次用它） */
function dayKeyOf(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function normKind(kind) {
  return PREFERENCE_KINDS.includes(kind) ? kind : 'other';
}

export class PreferenceStore {
  constructor(options) {
    this.cfg = {
      enabled: true,
      likeStep: 1,
      dislikeStep: -1,
      mentionWeight: 5,
      topN: 5,
      driftDays: 30,
      driftPercent: 95,
      staleBoost: true,
      maxEntries: 200,
      ...options?.cfg,
    };
    this.file = options.file;
    this.logger = options.logger;
    this.data = { version: DATA_VERSION, entries: [], lastDriftAt: null };
    this.writeTimer = null;
    this.closed = false;
  }

  async init() {
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.entries)) {
        this.data = {
          version: DATA_VERSION,
          entries: parsed.entries.filter((e) => e && typeof e.key === 'string'),
          lastDriftAt: typeof parsed.lastDriftAt === 'string' ? parsed.lastDriftAt : null,
        };
      }
    } catch {
      /* 没有档案就从空开始 */
    }
    this.drift();
    this.trimEntries();
    this.logger?.info?.(`喜好档案载入 ${this.data.entries.length} 条`);
  }

  /** 一条（新建或取已有） */
  upsert(key, kind) {
    const existing = this.data.entries.find((e) => e.key === key && e.kind === kind);
    if (existing) return existing;
    const entry = {
      key,
      kind,
      score: 0,
      liked: 0,
      disliked: 0,
      mentioned: 0,
      // 真的喜欢（她自己认定、很久都不会变）：不参与漂移
      anchor: false,
      // 行为信号一天最多加一次（同一天反复做不该刷分）
      lastBehaviorDay: null,
      createdAt: new Date().toISOString(),
      lastTouchedAt: new Date().toISOString(),
    };
    this.data.entries.push(entry);
    return entry;
  }

  /**
   * 行为信号：做过某件事（看 / 玩 / 写 / 学）——**一天最多 +1**，封顶 100。
   *
   * 只加不减：「看多了」不是扣分的理由（那是短期兴致，不该改长期口味）。
   *
   * @param {string} key
   * @param {string} kind
   * @param {{ at?: Date|number, step?: number }} [options]
   */
  noteBehavior(key, kind, options = {}) {
    if (!this.cfg.enabled) return null;
    const clean = String(key ?? '').trim();
    if (!clean) return null;

    const entry = this.upsert(clean, normKind(kind));
    const at = options.at instanceof Date ? options.at : new Date(options.at ?? Date.now());
    const day = dayKeyOf(at);
    entry.lastTouchedAt = at.toISOString();
    if (entry.lastBehaviorDay === day) {
      this.scheduleWrite();
      return entry;
    }

    entry.lastBehaviorDay = day;
    const step = Number.isFinite(Number(options.step)) ? Number(options.step) : this.cfg.likeStep;
    entry.score = clamp(round2(entry.score + step), SCORE_MIN, SCORE_MAX);
    entry.liked += 1;

    this.trimEntries();
    this.scheduleWrite();
    return entry;
  }

  /**
   * 打「真的喜欢」锚点：她自己认定很久都不会变的，**连漂移都不参与**。
   * 这不是奖励，是防止把长情误判成变心。
   */
  setAnchor(key, kind, anchor = true) {
    if (!this.cfg.enabled) return null;
    const clean = String(key ?? '').trim();
    if (!clean) return null;
    const entry = this.upsert(clean, normKind(kind));
    entry.anchor = anchor === true;
    entry.lastTouchedAt = new Date().toISOString();
    this.scheduleWrite();
    return entry;
  }

  /**
   * 行为信号：喜欢 / 不喜欢某件事（看了、玩了、吃了……）。
   * @param {'like'|'dislike'} signal
   */
  note(key, kind, signal, options = {}) {
    if (!this.cfg.enabled) return null;
    const clean = String(key ?? '').trim();
    if (!clean) return null;

    const entry = this.upsert(clean, normKind(kind));
    const step = options.step ?? (signal === 'like' ? this.cfg.likeStep : this.cfg.dislikeStep);
    entry.score = clamp(round2(entry.score + step), SCORE_MIN, SCORE_MAX);
    if (signal === 'like') entry.liked += 1;
    else entry.disliked += 1;
    entry.lastTouchedAt = new Date().toISOString();

    this.trimEntries();
    this.scheduleWrite();
    return entry;
  }

  /** 话信号：她明说「我喜欢 / 我不感冒」某件事（权重高于行为信号） */
  noteMention(key, kind, positive) {
    if (!this.cfg.enabled) return null;
    const clean = String(key ?? '').trim();
    if (!clean) return null;

    const entry = this.upsert(clean, normKind(kind));
    const step = this.cfg.mentionWeight * (positive ? 1 : -1);
    entry.score = clamp(round2(entry.score + step), SCORE_MIN, SCORE_MAX);
    entry.mentioned += 1;
    entry.lastTouchedAt = new Date().toISOString();

    this.trimEntries();
    this.scheduleWrite();
    return entry;
  }

  /**
   * 从 opinion 记忆同步话信号：只认带类别的前缀
   * （`口味·`=内容、`游戏·`、`音乐·`、`活动·`、`爱吃·`），避免把普通看法当喜好。
   */
  ingestOpinions(opinions) {
    if (!this.cfg.enabled) return;
    for (const opinion of opinions ?? []) {
      const key = String(opinion?.key ?? '').trim();
      const content = String(opinion?.content ?? '');
      const negative = NEGATIVE_RE.test(content);
      for (const { prefix, kind } of OPINION_PREFIXES) {
        if (!key.startsWith(prefix)) continue;
        const target = key.slice(prefix.length).trim();
        if (target) this.noteMention(target, kind, !negative);
        break;
      }
    }
  }

  /** 渲染喜好提示（幂等，可每轮调用）；还没有任何条目时返回空串 */
  renderHint() {
    if (!this.cfg.enabled) return '';
    const lines = [];
    for (const kind of PREFERENCE_KINDS) {
      const scoped = this.data.entries.filter((item) => item.kind === kind && item.score !== 0);
      if (scoped.length === 0) continue;

      const liked = scoped
        .filter((item) => item.score >= MILD_MIN)
        .sort((a, b) => b.score - a.score)
        .slice(0, this.cfg.topN)
        .map((item) => (item.anchor ? `${item.key}（认准的）` : item.key));
      // 刚有点苗头、还不够格说「喜欢」的（玩手机 / 玩游戏那种五分之一步的涨幅都在这里）
      const mild = scoped
        .filter((item) => item.score > 0 && item.score < MILD_MIN)
        .sort((a, b) => b.score - a.score)
        .slice(0, this.cfg.topN)
        .map((item) => item.key);
      const disliked = scoped
        .filter((item) => item.score < 0)
        .sort((a, b) => a.score - b.score)
        .slice(0, this.cfg.topN)
        .map((item) => item.key);

      const parts = [];
      if (liked.length > 0) parts.push(`喜欢 ${liked.join('、')}`);
      if (mild.length > 0) parts.push(`有点意思 ${mild.join('、')}`);
      if (disliked.length > 0) parts.push(`不感冒 ${disliked.join('、')}`);
      if (parts.length > 0) lines.push(`- ${KIND_LABELS[kind]}：${parts.join('；')}`);
    }
    if (lines.length === 0) return '';

    return `【我的喜好】（这些是我自己攒下来的印象，只是我记得的事，不是任务，也没有配额）\n${lines.join('\n')}`;
  }

  /** 某一类里分数最高的 n 条（「照自己的喜好挑」用） */
  topOf(kind, n = this.cfg.topN) {
    return this.data.entries
      .filter((item) => item.kind === kind && item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, n);
  }

  /** 某一类里最不感冒的 n 条 */
  avoidOf(kind, n = this.cfg.topN) {
    return this.data.entries
      .filter((item) => item.kind === kind && item.score < 0)
      .sort((a, b) => a.score - b.score)
      .slice(0, n);
  }

  snapshot() {
    return { entries: this.data.entries.map((e) => ({ ...e })), lastDriftAt: this.data.lastDriftAt };
  }

  /** 漂移：超 driftDays 全体向 0 靠，staleBoost 时这周期没碰过的再额外掉一次 */
  drift(now = Date.now()) {
    const last = this.data.lastDriftAt ? new Date(this.data.lastDriftAt).getTime() : 0;
    if (last && now - last < this.cfg.driftDays * DAY_MS) return;
    if (last) {
      const keep = clamp(this.cfg.driftPercent, 1, 100) / 100;
      for (const entry of this.data.entries) {
        // 她自己认定「真的很喜欢」的，不参与漂移——长情不该被时间判死刑
        if (entry.anchor === true) continue;
        entry.score = round2(entry.score * keep);
        // 用进废退：这一周期没被碰过的再掉一点
        if (this.cfg.staleBoost) {
          const touched = new Date(entry.lastTouchedAt).getTime();
          if (now - touched > this.cfg.driftDays * DAY_MS) entry.score = round2(entry.score * keep);
        }
      }
    }
    this.data.lastDriftAt = new Date(now).toISOString();
    this.scheduleWrite();
  }

  /** 超上限就丢分数最低的（0 分且久未碰的先走） */
  trimEntries() {
    const max = Math.max(20, this.cfg.maxEntries);
    if (this.data.entries.length <= max) return;
    this.data.entries.sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
    this.data.entries = this.data.entries.slice(0, max);
  }

  scheduleWrite() {
    if (this.closed) return;
    if (this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      void this.persist();
    }, 250);
    this.writeTimer.unref?.();
  }

  /** 原子写 */
  async persist() {
    try {
      const dir = path.dirname(this.file);
      await fs.mkdir(dir, { recursive: true });
      const tmp = `${this.file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      await fs.rename(tmp, this.file);
    } catch (error) {
      this.logger?.warn?.(`喜好档案落盘失败：${String(error)}`);
    }
  }

  async close() {
    this.closed = true;
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    await this.persist();
  }
}
