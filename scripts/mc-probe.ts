/**
 * Minecraft 连接探测
 *
 *   npm run mc:probe -- --port 51234
 *   npm run mc:probe -- --host 127.0.0.1 --port 51234 --name DaFeiYu --version 1.21.4
 *
 * 只做一次短连接，回答三个问题：
 *   1. 端口通不通、服务器版本是多少、她能不能登录进去（离线名会不会被踢）
 *   2. 进去以后能不能看见世界（坐标 / 维度 / 血量 / 饥饿 / 附近玩家 / 脚下方块）
 *   3. 她的手能不能动（按住前进 0.6 秒，看坐标有没有变化）
 *
 * 全程不动世界：不走远、不挖、不放、不打。参数缺省时连 127.0.0.1:25565。
 */
import mineflayer from 'mineflayer';

type Bot = ReturnType<typeof mineflayer.createBot>;

/** 从 `--key value` 里取值，取不到用默认值 */
function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : fallback;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function num(value: number, digits = 1): string {
  return Number.isFinite(value) ? value.toFixed(digits) : String(value);
}

/** 把坐标化成 "x, y, z" 便于肉眼比对 */
function pos(bot: Bot): string {
  const p = bot.entity?.position;
  if (!p) return '(还没有位置)';
  return `${num(p.x)}, ${num(p.y)}, ${num(p.z)}`;
}

async function main(): Promise<void> {
  const host = arg('host', '127.0.0.1');
  const port = Number.parseInt(arg('port', '25565'), 10);
  const username = arg('name', 'DaFeiYu');
  const version = arg('version', '');

  console.log('=== Minecraft 连接探测 ===');
  console.log(`目标：${host}:${port}`);
  console.log(`用户名：${username}（离线模式，不走微软登录）`);
  console.log(`版本：${version || '自动探测'}`);
  console.log(
    `mineflayer 支持范围：${mineflayer.oldestSupportedVersion} ~ ${mineflayer.latestSupportedVersion}\n`,
  );

  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error(`端口不合法：${arg('port', '')}`);
    process.exitCode = 1;
    return;
  }

  const bot = mineflayer.createBot({
    host,
    port,
    username,
    // 离线名：不需要第二个正版号，也不会把你的号顶下线
    auth: 'offline',
    // 留空则由 mineflayer 先 ping 服务器再协商协议版本
    ...(version ? { version } : {}),
    hideErrors: false,
    // 保留物理模拟：要靠它验证「按着前进会不会真的位移」
    physicsEnabled: true,
  } as Parameters<typeof mineflayer.createBot>[0]);

  let spawned = false;
  let failure = '';

  const startedAt = Date.now();

  // 25 秒还没进世界就算失败，避免脚本挂住
  const timeout = setTimeout(() => {
    if (spawned) return;
    failure = '25 秒内没有进入世界（端口通了但没进游戏，或被服务器/验证卡住）';
    console.error(`\n[失败] ${failure}`);
    try {
      bot.quit('probe timeout');
    } catch {
      /* 已经断了就算了 */
    }
  }, 25_000);

  bot.on('login', () => {
    console.log(`[登录成功] 协议版本：${bot.version || '(未知)'}`);
  });

  bot.on('kicked', (reason: unknown) => {
    failure = `被服务器踢出：${typeof reason === 'string' ? reason : JSON.stringify(reason)}`;
    console.error(`\n[被踢] ${failure}`);
  });

  bot.on('error', (error: Error) => {
    failure = `连接错误：${error.message}`;
    console.error(`\n[错误] ${failure}`);
  });

  bot.once('spawn', () => {
    void (async () => {
      spawned = true;
      clearTimeout(timeout);
      console.log(`[进入世界] 用时 ${((Date.now() - startedAt) / 1000).toFixed(1)} 秒\n`);

      // 等服务端把血量 / 区块状态推完，否则第一帧读出来是 undefined
      await new Promise((resolve) => setTimeout(resolve, 1_500));

      const under = bot.blockAt(bot.entity.position.offset(0, -1, 0));
      const players = Object.values(bot.players).map((item) => item.username);
      const nearby = Object.values(bot.entities)
        .filter((entity) => entity !== bot.entity && entity.position.distanceTo(bot.entity.position) <= 16)
        .map((entity) => `${entity.name ?? entity.type}@${num(entity.position.distanceTo(bot.entity.position))}m`);

      console.log('--- 世界状态 ---');
      console.log(`坐标：${pos(bot)}`);
      console.log(`维度：${bot.game.dimension} / 游戏版本：${bot.version}`);
      const health = typeof bot.health === 'number' ? bot.health : '(待同步)';
      const food = typeof bot.food === 'number' ? bot.food : '(待同步)';
      console.log(`血量：${health} / 饥饿：${food} / 等级：${bot.experience?.level ?? '-'}`);
      console.log(`脚下方块：${under ? `${under.name} (${under.position.x}, ${under.position.y}, ${under.position.z})` : '(读不到)'}`);
      console.log(`在线玩家：${players.length > 0 ? players.join('、') : '(只有她自己)'}`);
      console.log(`附近实体：${nearby.length > 0 ? nearby.slice(0, 8).join('、') : '(16 格内没有)'}`);

      // 手能不能动：按住前进 0.6 秒，看位移
      const before = bot.entity.position.clone();
      console.log('\n--- 动作通道 ---');
      console.log('按住前进 0.6 秒…');
      bot.setControlState('forward', true);
      await new Promise((resolve) => setTimeout(resolve, 600));
      bot.setControlState('forward', false);

      // 等一拍，让服务端的位移包回来
      await new Promise((resolve) => setTimeout(resolve, 500));
      const moved = bot.entity.position.distanceTo(before);

      if (moved > 0.05) {
        console.log(`[成功] 位移 ${num(moved, 2)} 格，按键与移动同步正常（${pos(bot)}）`);
      } else {
        console.log(`[异常] 位移 ${num(moved, 2)} 格：按键没生效，可能被服务器回弹或物理未同步`);
        failure = '按键没有产生位移';
      }

      if (flag('look')) {
        console.log('\n--- 背包 ---');
        const items = bot.inventory.items();
        console.log(
          items.length > 0
            ? items.map((item) => `${item.name}x${item.count}`).join('、')
            : '(空背包)',
        );
      }

      console.log('\n=== 探测结束 ===');
      try {
        bot.quit('probe done');
      } catch {
        /* 忽略 */
      }
    })();
  });

  bot.once('end', () => {
    clearTimeout(timeout);
    if (!spawned && failure) {
      process.exitCode = 1;
      console.error('\n[结论] 没连上，按上面的错误信息排查（端口 / 服务器是否开着 / 版本 / 正版验证）。');
    } else if (!spawned) {
      process.exitCode = 1;
      console.error('\n[结论] 连接被关闭，但没拿到明确原因。');
    } else if (failure) {
      process.exitCode = 1;
    } else {
      console.log('[结论] 一切正常，她可以进这个服。');
    }
  });
}

void main();
