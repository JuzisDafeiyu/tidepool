#!/usr/bin/env node
/**
 * pm2 启动包装
 *
 * 为什么需要它：Node 进程没法重启自己，必须有外部守护（pm2）把它拉起来。
 * 这一层负责「起来之前 / 起来之后崩溃」的事：
 *   安全模式判断 → 读重启原因 → 拉起主程序 → 健康窗口内崩了就回滚 → 回滚也起不来就进安全模式并告警。
 *
 * pm2 只负责拉起这个脚本，脚本再拉 `node dist/index.js`；
 * SIGTERM/SIGINT 原样转发，保证主程序能走优雅停机（drain + flush）。
 */
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const env = process.env;

const restartFlag = join(root, env.SELF_UPDATE_RESTART_FLAG?.trim() || 'data/RESTART_REQUEST');
const safeModeFlag = join(root, env.SELF_UPDATE_SAFE_MODE_FLAG?.trim() || 'data/SAFE_MODE');
const backupDir = join(root, env.SELF_UPDATE_BACKUP_DIR?.trim() || 'data/backups');
const stateFile = join(root, 'data', 'selfupdate', 'state.json');
const entry = join(root, 'dist', 'index.js');

const maxRollbacks = toInt(env.SELF_UPDATE_MAX_ROLLBACKS, 2);
const healthTimeoutMs = toInt(env.SELF_UPDATE_HEALTH_TIMEOUT_MS, 120_000);
/** 进快照的条目，与 src/selfupdate/backup.ts 保持一致 */
const SNAPSHOT_ENTRIES = ['src', 'scripts', 'package.json', 'package-lock.json', 'tsconfig.json'];

// 1. 入口不存在就别让 pm2 反复重启一个空壳
if (!existsSync(entry)) {
  console.error(`[start] 找不到入口 ${entry}，先执行 npm run build`);
  process.exit(1);
}

// 2. 安全模式：连续失败后不再自动拉起，等人处理
if (existsSync(safeModeFlag)) {
  console.error(`[start] 安全模式标记存在（${safeModeFlag}），不再自动启动。确认没问题后删掉这个文件。`);
  process.exit(1);
}

// 3. 重启原因：主进程负责删除，这里只打日志，读不出来也不影响启动
if (existsSync(restartFlag)) {
  try {
    const request = JSON.parse(readFileSync(restartFlag, 'utf8'));
    console.log(
      `[start] 本次是重启：${request.reason ?? '原因不明'}（来源 ${request.source ?? 'unknown'}）`,
    );
  } catch {
    console.warn('[start] 重启标记读不出来，按普通启动处理');
  }
}

// 4. 自更新待验证：这次启动要在健康窗口内确认「真的活着」
const state = readState();
const pending = state.pendingVerify ?? null;
if (pending) {
  console.log(`[start] 上一轮改过代码（快照 ${pending.backupId}），这次启动会在 ${Math.round(healthTimeoutMs / 1000)}s 内确认健康`);
}

let child = null;
let verified = false;
let shuttingDown = false;
let attempts = 0;

function readState() {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return {};
  }
}

function writeState(next) {
  try {
    mkdirSync(join(root, 'data', 'selfupdate'), { recursive: true });
    writeFileSync(stateFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  } catch (error) {
    console.warn(`[start] 写自更新状态失败：${error.message}`);
  }
}

function toInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** 取最近一份快照的目录名（pre-update-*） */
function latestBackup() {
  try {
    const names = readdirSync(backupDir)
      .filter((name) => existsSync(join(backupDir, name, 'backup.json')))
      .sort();
    return names.at(-1) ?? null;
  } catch {
    return null;
  }
}

/** 把快照盖回项目根：先删再拷，删掉的是这一轮新加的文件 */
function restoreBackup(id) {
  const dir = join(backupDir, id);
  let entries = SNAPSHOT_ENTRIES;
  try {
    const info = JSON.parse(readFileSync(join(dir, 'backup.json'), 'utf8'));
    if (Array.isArray(info.entries) && info.entries.length > 0) entries = info.entries;
  } catch {
    // 元信息读不出来就按默认条目恢复
  }

  for (const item of entries) {
    const from = join(dir, item);
    if (!existsSync(from)) continue;
    const to = join(root, item);
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true, preserveTimestamps: true });
  }
  console.log(`[start] 已回滚到快照 ${id}`);
}

/** 双重失败：主程序可能根本起不来，告警不能依赖它——最小通道直连 OneBot */
async function sendFixedAlert() {
  const text = '出问题了，我起不来了，你来看看';
  const owner = toInt(env.OWNER_QQ, 0);
  const url = env.ONEBOT_WS_URL?.trim();
  if (!owner || !url) {
    console.error(`[start] ${text}（没配 OWNER_QQ / ONEBOT_WS_URL，发不出去）`);
    return;
  }

  try {
    const { default: WebSocket } = await import('ws');
    await new Promise((resolve) => {
      const ws = new WebSocket(url, {
        headers: env.ONEBOT_ACCESS_TOKEN ? { Authorization: `Bearer ${env.ONEBOT_ACCESS_TOKEN}` } : {},
      });
      const done = () => {
        try {
          ws.close();
        } catch {
          // 关不掉就算了
        }
        resolve();
      };

      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            action: 'send_private_msg',
            params: { user_id: owner, message: [{ type: 'text', data: { text } }] },
            echo: 'selfupdate-alert',
          }),
        );
        setTimeout(done, 1_500);
      });
      ws.on('error', () => {
        console.error(`[start] ${text}（告警通道也连不上）`);
        done();
      });
      setTimeout(done, 8_000);
    });
  } catch (error) {
    console.error(`[start] ${text}（告警发送失败：${error.message}）`);
  }
}

/** 起一个子进程；返回 exit 的 promise */
function spawnChild() {
  attempts += 1;
  child = spawn(process.execPath, [entry], { cwd: root, stdio: 'inherit', env });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      shuttingDown = true;
      if (child && !child.killed) child.kill(signal);
    });
  }

  return new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
    child.on('error', (error) => {
      console.error(`[start] 拉起主程序失败：${error.message}`);
      resolve({ code: 1, signal: null });
    });
  });
}

async function main() {
  // 健康窗口计时：撑过 healthTimeoutMs 就算这次启动成功
  let healthTimer = null;
  const markHealthy = () => {
    if (verified) return;
    verified = true;
    if (healthTimer) clearTimeout(healthTimer);
    const current = readState();
    if (current.pendingVerify) {
      writeState({ ...current, pendingVerify: undefined, rollbacks: 0 });
      console.log('[start] 启动自检窗口已过，这次更新算成功');
    }
  };

  /** 每次拉起新进程都重新计时：健康窗口是按「这一次启动」算的 */
  const armHealthTimer = () => {
    if (!pending) return;
    if (healthTimer) clearTimeout(healthTimer);
    healthTimer = setTimeout(markHealthy, healthTimeoutMs);
  };

  armHealthTimer();

  let { code, signal } = await spawnChild();

  while (!shuttingDown && !verified && pending) {
    // 健康窗口内就退出了：这多半是坏代码，回滚再试
    if (healthTimer) clearTimeout(healthTimer);
    const current = readState();
    const rollbacks = (current.rollbacks ?? 0) + 1;
    writeState({ ...current, rollbacks });

    if (rollbacks > Math.max(1, maxRollbacks)) {
      writeState({ ...current, rollbacks, pendingVerify: undefined });
      mkdirSync(join(root, 'data'), { recursive: true });
      writeFileSync(
        safeModeFlag,
        `${JSON.stringify({ at: Date.now(), reason: '连续回滚仍起不来', rollbacks }, null, 2)}\n`,
        'utf8',
      );
      console.error('[start] 连续回滚仍起不来，已写安全模式，不再自动重启');
      await sendFixedAlert();
      process.exit(1);
    }

    const backup = latestBackup();
    if (!backup) {
      console.error('[start] 没有可用快照，回滚不了；写安全模式等人工处理');
      writeFileSync(
        safeModeFlag,
        `${JSON.stringify({ at: Date.now(), reason: '没有可用快照', rollbacks }, null, 2)}\n`,
        'utf8',
      );
      await sendFixedAlert();
      process.exit(1);
    }

    restoreBackup(backup);
    console.log(`[start] 第 ${rollbacks} 次回滚后重新拉起（尝试 ${attempts + 1}）`);
    armHealthTimer();
    ({ code, signal } = await spawnChild());
  }

  if (healthTimer) clearTimeout(healthTimer);

  if (signal) {
    console.log(`[start] 主程序被信号 ${signal} 结束`);
    process.exit(0);
  }
  process.exit(code ?? 0);
}

void main();
