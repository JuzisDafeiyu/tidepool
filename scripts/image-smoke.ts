/**
 * C0 冒烟脚本：探活 → 载模板 → 套参数 → 提交 → 轮询 /history → 取图落盘。
 * 用法：npm run image:smoke -- "一只橙色胖猫，赛博朋克霓虹背景"
 * 说明：底模是 Qwen-Image，中英文都认，直接用自然语言描述画面即可。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';

const BASE = (process.env.COMFYUI_BASE_URL ?? 'http://127.0.0.1:8188').replace(/\/+$/, '');
const PRESET_NAME = process.env.COMFYUI_WORKFLOW ?? 'qwen';
const WORKFLOW_DIR = join(process.cwd(), 'data', 'comfyui', 'workflows');
const OUT_DIR = join(process.cwd(), 'data', 'images');
const PROBE_TIMEOUT = 3000;
const RENDER_TIMEOUT = Number(process.env.COMFYUI_FIRST_TIMEOUT_MS ?? 180000);

type Workflow = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

interface Preset {
  workflow: string;
  template: string;
  defaults: Record<string, unknown>;
  map: Record<string, [string, string]>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function probe(): Promise<string> {
  try {
    const res = await fetch(`${BASE}/system_stats`, { signal: AbortSignal.timeout(PROBE_TIMEOUT) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as any;
    const dev = data?.devices?.[0];
    if (!dev) return 'ok（无 devices 字段）';
    return `${dev.name ?? '?'} / VRAM ${Math.round((dev.vram_total ?? 0) / 1024 ** 3)}GB`;
  } catch (err) {
    throw new Error(`ComfyUI 探活失败（${BASE}）：${(err as Error).message}。确认服务已启动、端口与配置一致`);
  }
}

async function available(node: string, field: string): Promise<string[]> {
  const res = await fetch(`${BASE}/object_info/${node}`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`/object_info 返回 HTTP ${res.status}`);
  const data = (await res.json()) as any;
  return data?.[node]?.input?.required?.[field]?.[0] ?? [];
}

async function main() {
  const startedAt = Date.now();
  const scene = process.argv.slice(2).join(' ').trim() || '一只橙色胖猫坐在机械键盘上，赛博朋克霓虹背景';

  console.log(`[1/6] 探活 ${BASE}`);
  console.log(`      ${await probe()}`);

  console.log(`[2/6] 载入模板 ${PRESET_NAME}`);
  const presets = JSON.parse(await readFile(join(WORKFLOW_DIR, 'presets.json'), 'utf8')) as Record<string, Preset>;
  const preset = presets[PRESET_NAME];
  if (!preset) throw new Error(`presets.json 里没有 ${PRESET_NAME}，现有：${Object.keys(presets).join(', ')}`);
  const wf = JSON.parse(await readFile(join(WORKFLOW_DIR, preset.workflow), 'utf8')) as Workflow;

  console.log('[3/6] 校验节点与模型');
  // 预设要么走 checkpoint，要么走 unet + clip + vae 三件套（Qwen 这类非 checkpoint 架构）
  const wanted: Array<[string, string, string, string]> = [
    ['checkpoint', 'CheckpointLoaderSimple', 'ckpt_name', 'models/checkpoints'],
    ['unet', 'UNETLoader', 'unet_name', 'models/diffusion_models'],
    ['clip', 'CLIPLoader', 'clip_name', 'models/text_encoders'],
    ['vae', 'VAELoader', 'vae_name', 'models/vae'],
  ];
  for (const [key, node, field, where] of wanted) {
    const name = preset.defaults[key];
    if (typeof name !== 'string' || !name) continue;
    const list = await available(node, field);
    if (!list.includes(name)) {
      throw new Error(`模型 ${name} 不在 ${where}。当前可用：${list.join(', ') || '(空)'}`);
    }
  }
  for (const node of Object.values(wf)) {
    if (!node?.class_type) throw new Error('模板结构异常：存在缺 class_type 的节点');
  }

  const seed = Math.floor(Math.random() * 2 ** 32);
  const values: Record<string, unknown> = {
    prompt: String(preset.template).replace('{scene}', scene),
    negative: preset.defaults.negative,
    width: preset.defaults.width,
    height: preset.defaults.height,
    steps: preset.defaults.steps,
    cfg: preset.defaults.cfg,
    sampler: preset.defaults.sampler,
    scheduler: preset.defaults.scheduler,
    seed,
    unet: preset.defaults.unet,
    clip: preset.defaults.clip,
    vae: preset.defaults.vae,
    shift: preset.defaults.shift,
    filename_prefix: preset.defaults.filename_prefix,
  };

  for (const [key, val] of Object.entries(values)) {
    const target = preset.map[key];
    if (!target || val === undefined) continue;
    const [nodeId, field] = target;
    const node = wf[nodeId];
    if (!node) throw new Error(`映射表指向不存在的节点 "${nodeId}"（参数 ${key}）`);
    node.inputs[field] = val;
  }

  const promptId = randomUUID();
  console.log(`[4/6] 提交 ${promptId}  seed=${seed} ${values.width}x${values.height} steps=${values.steps}`);
  const submit = await fetch(`${BASE}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: wf, client_id: `robot-${promptId}`, prompt_id: promptId }),
    signal: AbortSignal.timeout(15000),
  });
  const submitBody = (await submit.json().catch(() => ({}))) as any;
  if (!submit.ok) {
    const detail = submitBody?.node_errors ? JSON.stringify(submitBody.node_errors) : JSON.stringify(submitBody);
    throw new Error(`提交被拒（HTTP ${submit.status}）：${detail}`);
  }

  console.log('[5/6] 轮询 /history');
  const deadline = Date.now() + RENDER_TIMEOUT;
  let entry: any = null;
  while (Date.now() < deadline) {
    await sleep(1500);
    const res = await fetch(`${BASE}/history/${promptId}`, { signal: AbortSignal.timeout(10000) }).catch(() => null);
    if (!res?.ok) continue;
    const hist = (await res.json()) as any;
    entry = hist?.[promptId];
    if (entry) break;
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    if (elapsed % 15 < 2) console.log(`      等待中 ${elapsed}s`);
  }
  if (!entry) throw new Error(`等待超时（${Math.round(RENDER_TIMEOUT / 1000)}s），提示：首次出图含加载模型，可调大 COMFYUI_FIRST_TIMEOUT_MS`);

  const status = entry.status?.status_str;
  if (status && status !== 'success') {
    throw new Error(`执行失败（${status}）：${JSON.stringify(entry.status?.messages ?? entry.status)}`);
  }

  const outputs = entry.outputs ?? {};
  let image: any = null;
  for (const out of Object.values<any>(outputs)) {
    if (Array.isArray(out?.images) && out.images.length) {
      image = out.images[0];
      break;
    }
  }
  if (!image) throw new Error(`任务完成但没有产出图：${JSON.stringify(outputs)}`);

  console.log(`[6/6] 取图 ${image.filename}`);
  const viewUrl = `${BASE}/view?filename=${encodeURIComponent(image.filename)}&subfolder=${encodeURIComponent(image.subfolder ?? '')}&type=${encodeURIComponent(image.type ?? 'output')}`;
  const imgRes = await fetch(viewUrl, { signal: AbortSignal.timeout(30000) });
  if (!imgRes.ok) throw new Error(`/view 取图失败：HTTP ${imgRes.status}`);
  const raw = Buffer.from(await imgRes.arrayBuffer());

  const day = new Date().toISOString().slice(0, 10);
  const dir = join(OUT_DIR, day);
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${promptId.slice(0, 8)}.jpg`);
  const meta = await sharp(raw)
    .rotate()
    .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toFile(file);

  console.log('');
  console.log(`完成  ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  console.log(`尺寸  ${meta.width}x${meta.height}`);
  console.log(`seed  ${seed}`);
  console.log(`文件  ${file}`);
  console.log(`提示  ${scene}`);
}

main().catch((err) => {
  console.error('失败：' + (err as Error).message);
  process.exitCode = 1;
});
