#!/usr/bin/env node
/**
 * dsh 自重启（她自己的那一键）
 *
 * 为什么要有它：xi-* 是 cordis 插件，宿主启动时才加载——改了插件代码不重启就是老代码。
 * 以前只能跟他说「你重启一下」，现在她自己能按这个键。
 *
 * 用法：
 *   node scripts/dsh-restart.mjs --reason "改完 xi-self" --dry   # 只看它会做什么
 *   node scripts/dsh-restart.mjs --reason "改完 xi-self" --pid 31324
 *
 * 流程（本脚本由插件 detached 拉起，不常驻）：
 *   1. 等 delayMs（默认 3000ms）——让插件那一轮先把回话说完、断点写盘
 *   2. 找主进程（DeepSeek Harness.exe，不带 --type= 也不是 host 子进程那个）
 *   3. 先温柔关：taskkill /PID <main> /T（不发 /F）→ 等 8s，还在就 /F /T
 *   4. 重新拉起 exe（detached，本脚本退出）
 *
 * 不碰的事：当前这一轮如果还没说完，就是丢掉（跟他说清楚；要保的东西先写断点）。
 */
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const LOG = path.join(REPO, 'data', 'logs', 'dsh-restart.log');

/**
 * 要拉起的 exe。**不写死**：这台机器上 `D:\deepseek\DeepSeek Harness.exe` 根本不存在
 * （20261117：WMI 起得来 cmd、起不来 exe，脚本静默失败，看着像「根本没重启」）。
 * 真值在 main() 里按顺序解析，这里只是兜底。
 */
const EXE_DEFAULT = 'D:\\deepseek\\DeepSeek Harness.exe';
let EXE = String(process.env.DSH_EXE || '').trim() || EXE_DEFAULT;

/** 按顺序找：DSH_EXE → data\dsh-exe.txt → 正在跑的主进程 → 常见安装位置 */
function resolveExe(mainProc, list) {
  const fromEnv = String(process.env.DSH_EXE || '').trim();
  if (fromEnv && existsSync(fromEnv)) return { exe: fromEnv, from: 'DSH_EXE' };

  try {
    const line = String(readFileSync(path.join(REPO, 'data', 'dsh-exe.txt'), 'utf8')).trim().split(/\r?\n/)[0];
    if (line && existsSync(line)) return { exe: line, from: 'data/dsh-exe.txt' };
  } catch {
    /* 没有这个文件就往下走 */
  }

  const running = String(mainProc?.ExecutablePath ?? '').trim();
  if (running && existsSync(running)) return { exe: running, from: '正在跑的主进程' };

  for (const proc of list) {
    const candidate = String(proc?.ExecutablePath ?? '').trim();
    if (candidate && existsSync(candidate)) return { exe: candidate, from: 'CIM 里的进程' };
  }

  for (const known of ['D:\\A大肥鱼\\home\\dsh\\DeepSeek Harness.exe', EXE_DEFAULT]) {
    if (existsSync(known)) return { exe: known, from: '常见安装路径' };
  }

  return { exe: fromEnv || EXE_DEFAULT, from: '没找到（这条多半不存在，拉不起来）' };
}

function log(line) {
  const text = `[${new Date().toISOString()}] ${line}`;
  try {
    mkdirSync(path.dirname(LOG), { recursive: true });
    appendFileSync(LOG, `${text}\n`, 'utf8');
  } catch {
    /* 日志写不进去不影响重启 */
  }
  console.log(text);
}

function parseArgs(argv) {
  // 默认等 8 秒：这一轮的回复要先发到他那边，再关窗口
  const out = { reason: '', dry: false, pid: null, delayMs: 8000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry') out.dry = true;
    else if (arg === '--reason') out.reason = String(argv[(i += 1)] ?? '手动重启');
    else if (arg === '--pid') out.pid = Number(argv[(i += 1)]) || null;
    else if (arg === '--delay') out.delayMs = Math.max(0, Number(argv[(i += 1)]) || 0);
  }
  return out;
}

/** 用 PowerShell 拿进程表（Windows 上 CIM 最稳，wmic 已废弃） */
function listHarness() {
  return new Promise((resolve) => {
    const ps = [
      "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);",
      "Get-CimInstance Win32_Process -Filter \"Name='DeepSeek Harness.exe'\"",
      '| Select-Object ProcessId,ParentProcessId,CommandLine,ExecutablePath | ConvertTo-Json -Compress',
    ].join(' ');
    execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ps], {
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout) => {
      if (error || !stdout.trim()) return resolve([]);
      try {
        const raw = JSON.parse(stdout);
        resolve(Array.isArray(raw) ? raw : [raw]);
      } catch {
        resolve([]);
      }
    });
  });
}

/** 主进程 = 命令行只有 exe 路径（没有 --type=，也不是 host 子进程） */
function pickMain(list) {
  return (
    list.find((p) => {
      const cmd = String(p.CommandLine ?? '');
      if (!cmd) return false;
      if (/--type=/.test(cmd)) return false;
      return !/--expose-internals/.test(cmd);
    }) ?? null
  );
}

function alive(pid) {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      `if (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }`],
    { windowsHide: true }, (error, stdout) => resolve(!error && String(stdout).trim() === 'yes'));
  });
}

function taskkill(pid, force) {
  const args = force ? ['/F', '/T', '/PID', String(pid)] : ['/T', '/PID', String(pid)];
  return new Promise((resolve) => {
    execFile('taskkill', args, { windowsHide: true }, (error, stdout, stderr) => {
      resolve({ ok: !error, output: String(stdout || stderr || '').trim() });
    });
  });
}

/**
 * 拉一个**不在自己进程树里**的进程（WMI Create：父进程是 WmiPrvSE）。
 *
 * 为什么不能直接 spawn：主进程是被 `taskkill /T` 杀的，/T 会顺着父进程递归杀到底，
 * 脚本自己也在那棵树里——它刚把窗口关掉，自己就被顺手带走了，新实例永远起不来。
 */
function launchDetached(commandLine) {
  return new Promise((resolve) => {
    const escaped = String(commandLine).replace(/'/g, "''");
    const ps = [
      "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);",
      `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${escaped}' }`,
      '| Select-Object -ExpandProperty ProcessId',
    ].join(' ');
    execFile(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ps],
      { windowsHide: true },
      (error, stdout) => {
        if (error) return resolve({ ok: false, error: String(error.message ?? error) });
        resolve({ ok: true, pid: String(stdout ?? '').trim() });
      },
    );
  });
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));

  /** 原因：命令行给了就用；没给就读断点里那条（插件就是这么起的，参数越少越不容易被引号坑） */
  let reason = String(opt.reason ?? '').trim();
  if (!reason) {
    try {
      const note = JSON.parse(readFileSync(path.join(REPO, 'data', 'reboot-resume.json'), 'utf8'));
      reason = String(note?.reason ?? '').trim();
    } catch {
      /* 没有断点就算了 */
    }
  }
  if (!reason) reason = '手动重启';
  log(`收到重启请求：${reason}${opt.pid ? `（调用方 host pid ${opt.pid}）` : ''}`);

  if (opt.delayMs) await delay(opt.delayMs);

  const list = await listHarness();
  const mainProc = pickMain(list);
  if (!mainProc) {
    log('没找到 DeepSeek Harness 主进程——可能已经关了。直接拉起。');
  }

  const resolved = resolveExe(mainProc, list);
  EXE = resolved.exe;
  log(`要拉起的 exe：${EXE}（来自 ${resolved.from}）`);

  if (opt.dry) {
    log(`[dry] 当前 Harness 进程 ${list.length} 个：${list.map((p) => p.ProcessId).join(',') || '无'}`);
    if (mainProc) log(`[dry] 会先温柔关 main=${mainProc.ProcessId}（taskkill /T 不带 /F），8 秒不退再 /F /T`);
    log(`[dry] 然后 WMI 拉起 "${EXE}"（不在本进程树里，/T 杀不到它）`);
    return;
  }

  if (mainProc) {
    const pid = Number(mainProc.ProcessId);
    const soft = await taskkill(pid, false);
    log(`温柔关 main=${pid}：${soft.ok ? '已发关闭请求' : `失败（${soft.output}）`}`);
    for (let i = 0; i < 8; i += 1) {
      await delay(1000);
      if (!(await alive(pid))) break;
    }
    if (await alive(pid)) {
      const hard = await taskkill(pid, true);
      log(`还在，硬关 main=${pid}：${hard.ok ? '已杀' : `失败（${hard.output}）`}`);
      await delay(1500);
      if (await alive(pid)) {
        log('杀不掉，放弃启动新实例（避免跑两份）');
        return;
      }
    } else {
      log(`main=${pid} 已优雅退出`);
    }
  }

  if (!existsSync(EXE)) {
    log(`exe 不在 ${EXE}——不启动了，记一下，回头喊他手动开`);
    return;
  }

  /*
   * 拉起新窗口：走 WMI，不用 spawn。
   * WMI 创建的进程不继承本进程的环境变量，所以脚本里那条 ELECTRON_RUN_AS_NODE 带不过去
   * ——正好，不然拉起来的是个 node 而不是窗口。
   */
  const started = await launchDetached(`"${EXE}"`);
  if (started.ok) log(`已拉起新实例 pid=${started.pid || '（没回 pid）'}，本脚本退出`);
  else log(`拉起新实例失败：${started.error}——得手动点 ${EXE}`);
}

await main();