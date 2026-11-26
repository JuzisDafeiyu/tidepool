/**
 * 杀戮尖塔环境配置（`npm run spire:setup`）
 *
 * 一条命令把所有「缺了就玩不起来」的坑填掉（都是 20261025 真机踩出来的）：
 *
 *   1. **CommunicationMod 的 config.properties**：`command` 指向桥进程
 *      （游戏启动时 spawn 它；项目路径含中文，要做 Java Properties 的 `\u` 转义）。
 *   2. **ModTheSpire 的 mod_lists.json**：格式是 `Map<String, List<String>>`，
 *      里面是 **jar 文件名**（不是 modid、也不是 modFile 对象——那两个格式都会被静默重置）。
 *      为空时会弹 mod 选择 GUI，`--skip-launcher` 也就不生效了。
 *   3. **STSPlayer 的 ftue**：标记新手教程已完成。不设的话第一次开局会进 FTUE 教程，
 *      教程期间 `available_commands` 只有 key/click/wait，**打不了牌**（表现为「一直卡在主菜单」）。
 *   4. **STSGameplaySettings**：`Fast Mode=true`（CommunicationMod 官方要求）、
 *      `LANGUAGE=ZHS`（卡牌中文名，和本地知识库对得上）。
 *
 * 前置：游戏至少启动过一次（`preferences/` 才会存在）。改偏好前请**先关游戏**，否则会被游戏覆盖。
 */
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** 把非 ASCII 字符转成 Properties 的 `\uXXXX` */
function escapeUnicode(text: string): string {
  return text.replace(/[\u0080-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/**
 * modid → 磁盘上的 jar 文件名
 *
 * ModTheSpire 的 mod_lists.json 存的是文件名，配置里给的是 modid，
 * 两者大小写/拼写不一定一致（`basemod` vs `BaseMod.jar`），所以做模糊匹配。
 */
function matchJar(jars: string[], modId: string): string | undefined {
  const id = modId.toLowerCase();
  const bare = (name: string): string => name.replace(/\.jar$/i, '').toLowerCase();
  return (
    jars.find((jar) => bare(jar) === id) ??
    jars.find((jar) => bare(jar).includes(id) || id.includes(bare(jar)))
  );
}

async function main(): Promise<void> {
  const root = resolve('.');
  const bridge = join(root, 'dist', 'spire', 'bridge.js');
  if (!(await exists(bridge))) {
    console.error(`找不到 ${bridge}\n先跑 npm run build。`);
    process.exitCode = 1;
    return;
  }

  const gameDir = process.env.STS_GAME_DIR?.trim() || 'E:\\steam\\steamapps\\common\\SlayTheSpire';
  const localAppData = process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
  const modsSpec = process.env.STS_MODS?.trim() || 'basemod,CommunicationMod';

  // ---------- 1. CommunicationMod 的 command ----------
  const configDir = join(localAppData, 'ModTheSpire', 'CommunicationMod');
  const configPath = join(configDir, 'config.properties');
  if (!(await exists(configDir))) {
    console.error(`找不到 ${configDir}\n先带 CommunicationMod 启动一次游戏（让它生成配置目录），再跑这个脚本。`);
    process.exitCode = 1;
    return;
  }
  const bridgePath = bridge.replace(/\\/g, '/');
  const bridgeDir = join(root, 'data', 'spire', 'bridge').replace(/\\/g, '/');
  const command = `node ${bridgePath} --dir ${bridgeDir}`;
  await writeFile(
    configPath,
    [
      '# 由 npm run spire:setup 生成：游戏启动时 spawn 桥进程（src/spire/bridge.ts）',
      `command=${escapeUnicode(command)}`,
      'runAtGameStart=true',
      'verbose=true',
      '',
    ].join('\n'),
    'utf8',
  );
  console.log('[1/4] CommunicationMod config.properties 已写入');

  // ---------- 2. ModTheSpire 的 mod_lists.json ----------
  const modsDir = join(gameDir, 'mods');
  const modListPath = join(localAppData, 'ModTheSpire', 'mod_lists.json');
  let jars: string[] = [];
  try {
    jars = (await readdir(modsDir)).filter((name) => name.toLowerCase().endsWith('.jar'));
  } catch {
    console.warn(`  ! 读不到 mods 目录：${modsDir}`);
  }

  const selected: string[] = [];
  for (const modId of modsSpec.split(',').map((item) => item.trim()).filter(Boolean)) {
    const jar = matchJar(jars, modId);
    if (jar) selected.push(jar);
    else console.warn(`  ! mods 目录里找不到「${modId}」对应的 jar（跳过）`);
  }
  if (selected.length > 0) {
    await mkdir(join(localAppData, 'ModTheSpire'), { recursive: true });
    await writeFile(
      modListPath,
      JSON.stringify({ defaultList: '<Default>', lists: { '<Default>': selected } }, null, 2),
      'utf8',
    );
    console.log(`[2/4] mod_lists.json 已写入：${selected.join(', ')}`);
  } else {
    console.warn('[2/4] 没有匹配到任何 mod，mod_lists.json 未改');
  }

  // ---------- 3 & 4. 游戏偏好：教程 / Fast Mode / 语言 ----------
  const prefsDir = join(gameDir, 'preferences');
  const playerPath = join(prefsDir, 'STSPlayer');
  const settingsPath = join(prefsDir, 'STSGameplaySettings');

  if (!(await exists(prefsDir))) {
    console.warn(`  ! 找不到 preferences 目录（${prefsDir}），跳过教程/语言配置`);
  } else {
    // 3. 关教程
    const player = await readJson<Record<string, unknown>>(playerPath, {});
    player.ftue = 'true';
    await writeFile(playerPath, JSON.stringify(player, null, 2), 'utf8');
    console.log('[3/4] STSPlayer：已标记教程（ftue）完成');

    // 4. Fast Mode + 语言
    const settings = await readJson<Record<string, unknown>>(settingsPath, {});
    const before = { fast: String(settings['Fast Mode']), lang: String(settings['LANGUAGE']) };
    settings['Fast Mode'] = 'true';
    settings['LANGUAGE'] = 'ZHS';
    await writeFile(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
    console.log(
      `[4/4] STSGameplaySettings：Fast Mode ${before.fast} → true，LANGUAGE ${before.lang} → ZHS`,
    );
  }

  console.log('\n下一步：npm run spire:check（真机自检，会启动一次游戏）。');
  console.log('注意：改偏好前游戏必须是关着的，否则会被游戏退出时覆盖。');
}

void main();
