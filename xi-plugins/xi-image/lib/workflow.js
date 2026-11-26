// @ts-check
/**
 * 工作流模板与参数映射（等价搬自旧栈 `src/image/workflow.ts`）
 *
 * 模板是**数据不是代码**：节点 ID 只出现在 `presets.json` 的 `map` 里，
 * 代码永远按「语义参数名」找落点，改节点结构不需要动代码。
 *
 * 语义参数 → `[节点 ID, 字段名]`；模板要源图却没给时当场说清楚，
 * 别让 LoadImage 拿着空串去报错。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ImageError } from './client.js';

/** 尺寸必须能被 8 整除，不是就吸附到最近的倍数 */
export function snapSide(value) {
  return Math.max(64, Math.round(Number(value) / 8) * 8);
}

/**
 * @param {{dir:string, logger?:any}} options
 */
export function createWorkflowLibrary(options) {
  const dir = options.dir;
  const log = options.logger ?? { debug: () => {} };
  /** @type {Record<string, any>|null} */
  let cache = null;

  /** 读取全部预设（带缓存，模板文件改了要重启） */
  async function presets() {
    if (cache) return cache;
    try {
      const raw = await readFile(join(dir, 'presets.json'), 'utf8');
      cache = JSON.parse(raw);
      return cache;
    } catch (error) {
      throw new ImageError(`读不到 presets.json（${dir}）：${error instanceof Error ? error.message : String(error)}`, 'invalid');
    }
  }

  /** 取单个预设；名字不存在时列出可用的，方便他改口 */
  async function preset(name) {
    const all = await presets();
    const found = all?.[name];
    if (!found) throw new ImageError(`没有叫「${name}」的预设，可用：${Object.keys(all ?? {}).join('、')}`, 'invalid');
    return found;
  }

  /**
   * 按语义参数构建可提交的工作流
   * @param {string} name 预设名
   * @param {string} scene 模型给的场景描述
   * @param {Record<string, any>} [overrides] 覆盖项（width/height/steps/seed/negative…）
   */
  async function build(name, scene, overrides = {}) {
    const spec = await preset(name);

    /** @type {any} */
    let workflow;
    try {
      const raw = await readFile(join(dir, spec.workflow), 'utf8');
      workflow = JSON.parse(raw);
    } catch (error) {
      throw new ImageError(`读不到工作流模板 ${spec.workflow}：${error instanceof Error ? error.message : String(error)}`, 'invalid');
    }

    const defaults = spec.defaults ?? {};
    const trigger = typeof spec.trigger_words === 'string' ? spec.trigger_words.trim() : '';
    const template = typeof spec.template === 'string' && spec.template ? spec.template : '{scene}';

    // 触发词由代码前置，绝不指望模型记得写
    const promptText = template.replace('{scene}', scene).replace('{trigger}', trigger).trim();
    const finalPrompt = trigger && !promptText.includes(trigger) ? `${trigger}, ${promptText}` : promptText;

    const width = snapSide(Number(overrides.width ?? defaults.width ?? 1024));
    const height = snapSide(Number(overrides.height ?? defaults.height ?? 1024));

    /** @type {Record<string, any>} */
    const values = {
      prompt: finalPrompt,
      negative: String(overrides.negative ?? defaults.negative ?? ''),
      width,
      height,
      steps: Number(overrides.steps ?? defaults.steps ?? 28),
      cfg: Number(defaults.cfg ?? 6),
      sampler: defaults.sampler,
      scheduler: defaults.scheduler,
      seed: Number(overrides.seed ?? 0),
      checkpoint: defaults.checkpoint,
      // 非 checkpoint 架构（Qwen / Flux）拆成三件套加载，另外多一个采样偏移
      unet: defaults.unet,
      clip: defaults.clip,
      vae: defaults.vae,
      shift: defaults.shift,
      // 角色/画风 LoRA：Qwen 走 LoraLoaderModelOnly（它没有传统 CLIP 可 patch）
      lora: defaults.lora,
      lora_strength: defaults.lora_strength,
      filename_prefix: defaults.filename_prefix ?? 'robot/',
      // 图生图专用：denoise 决定改动幅度，image 是 ComfyUI input 里的文件名
      denoise: overrides.denoise ?? defaults.denoise,
      image: overrides.image,
      // ControlNet 专用：模型名、约束强度、canny 阈值
      controlnet: defaults.controlnet,
      control_strength: overrides.control_strength ?? defaults.control_strength,
      canny_low: defaults.canny_low,
      canny_high: defaults.canny_high,
    };

    // 模板要源图却没给，当场说清楚
    if (spec.map?.image && !values.image) {
      throw new ImageError(`预设 ${name} 是图生图，需要一张源图`, 'invalid');
    }

    for (const [key, value] of Object.entries(values)) {
      if (value === undefined || value === null) continue;
      const target = spec.map?.[key];
      if (!target) continue;
      const [nodeId, field] = target;
      const node = workflow[nodeId];
      if (!node) {
        throw new ImageError(`预设 ${name} 的映射表把「${key}」指向了不存在的节点 ${nodeId}`, 'invalid');
      }
      node.inputs[field] = value;
    }

    log.debug?.(`工作流 ${name} 构建完成：${width}x${height} steps=${String(values.steps)}`);
    return { workflow, preset: name, values, size: [width, height] };
  }

  /** 提交前校验：节点类存在、模型文件在可用列表里 */
  async function validate(workflow, objectInfo) {
    const known = new Set(Object.keys(objectInfo ?? {}));
    /** @type {Set<string>} */
    const missing = new Set();
    for (const node of Object.values(workflow ?? {})) {
      if (!node?.class_type) throw new ImageError('模板结构异常：有节点缺 class_type', 'invalid');
      if (known.size > 0 && !known.has(node.class_type)) missing.add(node.class_type);
    }
    if (missing.size > 0) throw new ImageError(`工作流里有节点没装：${[...missing].join('、')}`, 'invalid');

    // 每种加载节点各管一个目录，缺哪个都提前说清楚，别等 ComfyUI 甩内部报错
    /** @type {Array<[string, string, string]>} */
    const loaders = [
      ['CheckpointLoaderSimple', 'ckpt_name', 'models/checkpoints'],
      ['ControlNetLoader', 'control_net_name', 'models/controlnet'],
      ['UNETLoader', 'unet_name', 'models/diffusion_models'],
      ['CLIPLoader', 'clip_name', 'models/text_encoders'],
      ['VAELoader', 'vae_name', 'models/vae'],
      ['LoraLoaderModelOnly', 'lora_name', 'models/loras'],
    ];
    for (const [classType, field, where] of loaders) {
      const spec = objectInfo?.[classType]?.input?.required?.[field]?.[0];
      if (Array.isArray(spec)) checkModels(workflow, classType, field, spec, where);
    }
  }

  /** 某个加载节点的取值必须在 ComfyUI 的可用列表里 */
  function checkModels(workflow, classType, field, available, where) {
    for (const node of Object.values(workflow ?? {})) {
      if (node.class_type !== classType) continue;
      const name = String(node.inputs?.[field] ?? '');
      if (!available.includes(name)) {
        throw new ImageError(`模型 ${name} 不在 ${where}，现有：${available.join('、') || '（空）'}`, 'invalid');
      }
    }
  }

  return { presets, preset, build, validate };
}