/**
 * 改桌面端打包好的前端：给聊天窗口加两条「触发原因」文案。
 *
 * 为什么要在打包文件里改：`xi-restart` / `xi-own-time` 这两条消息是汐自己发起的
 * （她自己重启回来、空闲时间找你说话），但 0.2.2-rc.3 的 `dsh-client-ui-chat` 只认
 * `cordis-host-runner` 那几个来源，别的来源会退化成通用标题。宿主没给扩展点，
 * 只能就地改（对照见 `scripts/asar-*.mjs`：先解包 / 改 / 再 `asar-rebuild` 回去）。
 *
 * 用法：
 *   1. `node scripts/asar-extract-tree.mjs D:\deepseek\resources\app.asar data\asar-out`
 *   2. `node scripts/asar-patch-frontend.mjs`（默认改 data/asar-out 里那份）
 *   3. `node scripts/asar-rebuild.mjs --from <原 asar> --to <新 asar> --replace "包内路径=本地文件"`
 *   4. 关掉应用、用新 asar 覆盖、再开
 *
 * **注意**：dsh 自动更新会整个换掉 app.asar，补丁随之消失（20261117 就更新过一次），
 * 更新之后要重打；别当它是永久生效的。
 */
import { readFileSync, writeFileSync } from 'node:fs';

const path = process.argv[2] || 'data/asar-out/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js';
let source = readFileSync(path, 'utf8');
const before = source.length;

const patches = [
  {
    label: 'zh 文案',
    from: ',"message.trigger.explanation":`这条通知触发了本轮回复。`',
    to: ',"message.trigger.xiRestart":`汐自己回来了`,"message.trigger.xiIdle":`空闲时间，自己找你说话`,"message.trigger.explanation":`这条通知触发了本轮回复。`',
  },
  {
    label: 'en 文案',
    from: '"message.trigger.explanation":`This notification triggered this response.`',
    to: '"message.trigger.xiRestart":`Xi is back`,"message.trigger.xiIdle":`Idle time`,"message.trigger.explanation":`This notification triggered this response.`',
  },
  {
    label: '标题分派',
    from: 'case`cordis-host-runner`:title=`message.trigger.plugin`;icon=`plugin`;break;',
    to: 'case`xi-restart`:title=`message.trigger.xiRestart`;icon=`plugin`;break;case`xi-own-time`:title=`message.trigger.xiIdle`;icon=`schedule`;break;case`cordis-host-runner`:title=`message.trigger.plugin`;icon=`plugin`;break;',
  },
];

let failed = 0;
for (const patch of patches) {
  const count = source.split(patch.from).length - 1;
  if (count !== 1) {
    console.log(`✗ ${patch.label}：命中 ${count} 处，应为 1，停止`);
    failed = 1;
    break;
  }
  source = source.replace(patch.from, patch.to);
  console.log(`✓ ${patch.label}`);
}
if (failed) process.exit(1);

writeFileSync(path, source);
console.log(`已写回：${before} → ${source.length} 字节`);