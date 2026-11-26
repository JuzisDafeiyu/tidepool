/**
 * 桥进程协议自检（`npm run spire:bridge-check`）
 *
 * 不需要真游戏：模拟 CommunicationMod 的行为，真实 spawn `dist/spire/bridge.js`，
 * 验证三件事：
 *   1. 桥启动后发 `ready`（游戏靠它判断外部进程就绪）；
 *   2. 游戏状态从 stdin 进来后，桥把 state.json + 单调递增的 state.seq 落盘；
 *   3. 主 agent 写的 command.txt 会被桥读到、转成 stdout 一行（游戏按行收命令）。
 *
 * 这三步通了，说明 stdio ↔ 文件 的转发链路是对的；真机只差游戏侧配置。
 */
import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const dir = resolve('data/spire/bridge-check');
const bridge = resolve('dist/spire/bridge.js');

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed += 1;
    console.log(`  PASS  ${name}${detail ? `（${detail}）` : ''}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? `（${detail}）` : ''}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** 等到条件成立或超时（返回是否成立） */
async function waitUntil(probe: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return true;
    await sleep(100);
  }
  return false;
}

async function main(): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });

  console.log(`桥进程自检：spawn ${bridge}`);
  const child = spawn(process.execPath, [bridge, '--dir', dir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });

  try {
    // 1. 握手：桥必须主动发 ready
    const readyOk = await waitUntil(() => stdout.includes('ready'), 8_000);
    check('启动后发 ready', readyOk, readyOk ? '收到 ready' : `stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`);

    // 2. 状态落盘：模拟游戏发一条状态 JSON 到桥的 stdin
    const fakeState = {
      available_commands: ['play', 'end', 'state'],
      ready_for_command: true,
      in_game: true,
      game_state: {
        screen_type: 'NONE',
        current_hp: 68,
        max_hp: 75,
        floor: 1,
        act: 1,
        gold: 99,
        class: 'IRONCLAD',
        room_type: 'MonsterRoom',
        combat_state: {
          turn: 1,
          hand: [{ name: 'Strike', cost: 1, is_playable: true, has_target: true }],
          monsters: [{ name: 'Jaw Worm', current_hp: 44, max_hp: 44, intent: 'ATTACK', move_adjusted_damage: 11 }],
          player: { current_hp: 68, max_hp: 75, block: 0, energy: 3 },
        },
      },
    };
    child.stdin.write(`${JSON.stringify(fakeState)}\n`);

    const stateOk = await waitUntil(async () => {
      try {
        return (await readFile(join(dir, 'state.json'), 'utf8')).length > 10;
      } catch {
        return false;
      }
    }, 5_000);
    const stateText = stateOk ? await readFile(join(dir, 'state.json'), 'utf8') : '';
    const parsed = stateText ? (JSON.parse(stateText) as { game_state?: { screen_type?: string } }) : {};
    check(
      '状态落盘 state.json',
      stateOk && parsed.game_state?.screen_type === 'NONE',
      stateOk ? `screen_type=${parsed.game_state?.screen_type}` : '没等到 state.json',
    );

    const seqFirst = Number((await readFile(join(dir, 'state.seq'), 'utf8').catch(() => '0')).trim());
    check('状态序号 state.seq', seqFirst >= 1, `seq=${seqFirst}`);

    // 3. 命令下发：主 agent 写 command.txt，桥要把它变成 stdout 的一行
    const before = stdout.length;
    await writeFile(join(dir, 'command.txt'), 'END', 'utf8');
    const commandOk = await waitUntil(() => stdout.slice(before).includes('END'), 5_000);
    check('命令转 stdout', commandOk, commandOk ? '收到 END' : `stdout 增量=${JSON.stringify(stdout.slice(before))}`);

    // 4. 第二条状态：确认序号递增（不是一遍就死）
    child.stdin.write(`${JSON.stringify({ ...fakeState, game_state: { ...fakeState.game_state, floor: 2 } })}\n`);
    const seqSecondOk = await waitUntil(async () => {
      const seq = Number((await readFile(join(dir, 'state.seq'), 'utf8').catch(() => '0')).trim());
      return seq >= seqFirst + 1;
    }, 5_000);
    check('第二条状态使序号递增', seqSecondOk, seqSecondOk ? `seq≥${seqFirst + 1}` : '序号没涨');

    // 5. 文件被读走后要删掉（不然下一条状态会重复吃同一个命令）
    const commandGone = await waitUntil(async () => {
      try {
        await readFile(join(dir, 'command.txt'), 'utf8');
        return false;
      } catch {
        return true;
      }
    }, 3_000);
    check('命令文件读后即删', commandGone);
  } finally {
    child.kill();
    await sleep(300);
  }

  console.log(`\n结果：${passed} 项通过，${failed} 项失败`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error('自检异常：', error);
  process.exitCode = 1;
});
