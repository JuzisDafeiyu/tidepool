/**
 * 桌宠假状态服务（验证用，不参与生产）
 *
 * 用途：机器人本体没装依赖、起不来时，用它冒充 `Live2dPetServer`，
 * 往桌宠推 speak / PetFrame / ping，验证「表情、口型、抬头、身体倾斜」四条链路。
 *
 * 协议与 `src/live2d/pet-server.ts` 完全一致（因此不是"另立一套"）：
 *   { type:'speak', durationMs }   开始说话（页面按字数自己生成口型）
 *   { type:'speak-end' }           说完
 *   { type:'ping' }                30 秒一次心跳
 *   { expression, head, body, energy }  状态帧（PetFrame 的子集）
 *
 *   node scripts/pet-fake-server.mjs
 *   端口跟桌宠一致：LIVE2D_PET_PORT，默认 38091
 */
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.LIVE2D_PET_PORT) || 38091;

/** 剧本：每 6 秒一步，循环演，肉眼能看出四件事都生效 */
const SCRIPT = [
  { label: '开心（抬头 + 身体前倾 + 活力高）', frame: { expression: 'happy', head: 0.6, body: 0.5, energy: 0.95 }, speak: 2600 },
  { label: '低落（低头 + 后仰 + 活力低 → 呼吸变慢）', frame: { expression: 'sleep', head: -0.7, body: -0.5, energy: 0.1 } },
  { label: '说话（嘴开合，表情保持平静）', frame: { expression: 'neutral', head: 0.05, body: 0, energy: 0.6 }, speak: 3200 },
  { label: '惊讶 + 大幅抬头', frame: { expression: 'surprised', head: 0.9, body: 0.2, energy: 1 } },
  { label: '害羞', frame: { expression: 'love', head: -0.2, body: 0.3, energy: 0.5 } },
];

const wss = new WebSocketServer({ host: '127.0.0.1', port: PORT });

wss.on('listening', () => {
  console.log(`[fake] 假状态服务已监听 ws://127.0.0.1:${PORT}`);
  console.log('[fake] 等桌宠连上来（它会每 3 秒重连一次）…');
});

wss.on('connection', (socket) => {
  console.log('[fake] 桌宠连上了 → 开始演剧本');

  // 心跳：跟真服务一样 30 秒一次，否则页面 45 秒后会显示「离线」
  const heartbeat = setInterval(() => {
    if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'ping' }));
  }, 30_000);

  let step = 0;
  const tick = () => {
    if (socket.readyState !== 1) return;
    const item = SCRIPT[step % SCRIPT.length];
    step++;
    console.log(`[fake] ${step}. ${item.label}`);
    socket.send(JSON.stringify({ type: 'ping' }));
    socket.send(JSON.stringify(item.frame));
    if (item.speak) {
      socket.send(JSON.stringify({ type: 'speak', durationMs: item.speak }));
      setTimeout(() => {
        if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'speak-end' }));
      }, item.speak + 100);
    }
  };

  tick();
  const timer = setInterval(tick, 6000);

  socket.on('close', () => {
    clearInterval(heartbeat);
    clearInterval(timer);
    console.log('[fake] 桌宠断开了');
  });
});

process.on('SIGINT', () => {
  console.log('\n[fake] 收到 Ctrl+C，退出');
  wss.close();
  process.exit(0);
});
