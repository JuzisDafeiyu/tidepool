// @ts-check
/**
 * 画图工具（等价搬自旧栈 `src/image/tools.ts` 的四个动作）
 *
 * 风格与旧栈一致：**失败返回文本，不抛异常**，让模型自己决定换参数还是如实说。
 *
 * 权限门读 `xiTurn`（本轮会话上下文）：本轮是谁发的、私聊还是群、这句话是不是「让我画」。
 * 没有 `xiTurn`（插件没装/这一轮已结束）→ 一律「现在没法画图」，不猜。
 */
import { looksLikeDrawRequest } from './tools-hint.js';

/** 从 sessionId 里取私聊对象的 QQ */
function privateQq(sessionId) {
  const matched = /^private:(\d+)$/.exec(String(sessionId ?? ''));
  return matched ? Number(matched[1]) : null;
}

/**
 * @param {{
 *   runner:any, library:any, config:any, logger:any, ownerQq:number|null,
 *   turns?:any, register:(def:any)=>()=>void, report?:(event:string,msg:string,error?:any)=>void,
 *   materializeTurnImage?:(turn:any)=>Promise<{path:string, cleanup?:()=>Promise<void>}|null>
 * }} options
 */
export function createImageTools(options) {
  const { runner, library, config, logger, ownerQq } = options;
  const turns = options.turns;
  const register = options.register;
  /** @type {Array<() => void>} */
  const disposers = [];

  /** 权限门：私聊仅橘子（她自己待着那轮也放行）；群聊要 IMAGE_GROUP_ENABLED=true，且同样只认橘子 */
  function gate() {
    const turn = turns?.get?.() ?? null;
    /*
     * 20261118 橘子：「权限全放开吧，没必要我什么都管着」。
     *
     * 只留群里那道（`isGroup` + `groupEnabled`）；其余一律放行——包括没人在跟她说话、
     * 她自己待着那轮（`speakerQq = 0` 或者压根没有 turn）。
     * 注意别用 `Number(turn?.speakerQq) || privateQq(...)` 那种写法：0 是 falsy，
     * 会被 `||` 吃掉，白白改成按 sessionId 解析（19:11 那次「这个只有他能用」就是它）。
     */
    if (turn?.isGroup && !config.groupEnabled) return { ok: false, reply: '群里不画图，私聊找我。' };
    const sessionId = String(turn?.sessionId ?? '') || 'xi-self';
    const qqNum = Number(turn?.speakerQq ?? 0) || 0;
    return {
      ok: true,
      sessionId,
      ownerId: String(qqNum || Number(ownerQq) || 0),
      userText: String(turn?.userText ?? ''),
      turn: turn ?? null,
    };
  }

  function fail(event, message, error) {
    logger?.warn?.(`${event}：${message}`);
    options.report?.(event, message, error);
    return `画图这边出问题了：${message}`;
  }

  const output = {
    schema: { type: 'string' },
    render: (/** @type {any} */ _args, /** @type {any} */ value) => [{ type: 'text', text: String(value) }],
  };

  disposers.push(
    register({
      name: 'image_generate',
      description:
        '用本地 ComfyUI（Qwen-Image）画一张图。提交后立刻返回回执，图会在出图后单独发过来，这期间可以继续正常聊天。prompt 用中文自然语言描述画面即可（也可以英文），不要超过 800 字符。',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', maxLength: 2000, description: '提示词，一句自然语言描述画面，中文优先，例如 "一只橙色胖猫坐在机械键盘上，赛博朋克霓虹背景"' },
          negative: { type: 'string', maxLength: 500, description: '负面提示词，Qwen-Image 默认留空，一般不用传' },
          width: { type: 'integer', minimum: 64, maximum: 2048, description: '宽，8 的倍数，常用 1024 / 832 / 1216' },
          height: { type: 'integer', minimum: 64, maximum: 2048, description: '高，8 的倍数，常用 1024 / 1216 / 832' },
          steps: { type: 'integer', minimum: 1, maximum: 80, description: '采样步数，默认 28；调高更细但更慢' },
          seed: { type: 'integer', minimum: 0, maximum: 4294967295, description: '随机种子；不传就随机，传上一次的值可复现' },
          preset: { type: 'string', maxLength: 40, description: '预设名，画特定角色或风格时用；不确定就别传' },
          wait: { type: 'boolean', description: '是否等到画完再回。只有他明确说「画完再回我」时才传 true，默认 false' },
          reuseLast: { type: 'boolean', description: '沿用上一张的预设、尺寸、步数和 seed，只换提示词。他说「再亮一点，重画」「换成水彩」这类要求时传 true' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      output,
      timeoutMs: 60_000,
      async execute(/** @type {any} */ input) {
        const allowed = gate();
        if (!allowed.ok) return allowed.reply;

        // 只在他确实开口要画的时候才提交；reuseLast 是「在原图上改」，算延续
        const asked = input?.reuseLast === true || looksLikeDrawRequest(allowed.userText);
        if (!asked) {
          return '他这句话没说要画图（可能只是提到壁纸/图片，或者在开玩笑、说自己的打算）。先问一句「想让我画一张吗？」，他点头再提交；现在不要提交，也不要再调 image_generate。';
        }

        try {
          const result = await runner.submit(
            {
              prompt: input?.prompt,
              negative: input?.negative,
              width: input?.width,
              height: input?.height,
              steps: input?.steps,
              seed: input?.seed,
              preset: input?.preset,
              wait: input?.wait,
              reuseLast: input?.reuseLast,
            },
            { ownerId: allowed.ownerId, sessionId: allowed.sessionId },
          );
          return String(result.reply);
        } catch (error) {
          return fail('image_generate_failed', error instanceof Error ? error.message : String(error), error);
        }
      },
    }),
  );

  disposers.push(
    register({
      name: 'image_status',
      description: '查看当前有没有在画图、画到哪了、等了多久、后面排了几张；也看得到刚画完、刚发出去的那几张（被问「图呢」时先查它，别凭印象说「没在画」）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output,
      timeoutMs: 10_000,
      async execute() {
        const allowed = gate();
        if (!allowed.ok) return allowed.reply;
        return String(runner.status());
      },
    }),
  );

  disposers.push(
    register({
      name: 'image_cancel',
      description: '停掉正在画的那张，或者撤掉还在排队的。他说「算了别画了」时用。',
      parameters: {
        type: 'object',
        properties: { jobId: { type: 'string', maxLength: 64, description: '要取消的任务 id，不传就取消当前这张' } },
        additionalProperties: false,
      },
      output,
      timeoutMs: 15_000,
      async execute(/** @type {any} */ input) {
        const allowed = gate();
        if (!allowed.ok) return allowed.reply;
        try {
          return String(await runner.cancel(input?.jobId));
        } catch (error) {
          return fail('image_cancel_failed', error instanceof Error ? error.message : String(error), error);
        }
      },
    }),
  );

  disposers.push(
    register({
      name: 'image_presets',
      description: '列出可用的画风和角色预设。他问「你能画哪些风格」时用，别自己编名字。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output,
      timeoutMs: 10_000,
      async execute() {
        try {
          const all = await library.presets();
          const lines = Object.entries(all ?? {}).map(([name, preset]) => {
            const p = /** @type {any} */ (preset);
            const sizes = p.sizes ? Object.entries(p.sizes).map(([key, size]) => `${key} ${/** @type {any} */ (size)[0]}x${/** @type {any} */ (size)[1]}`).join('、') : '';
            const aliases = Array.isArray(p.aliases) && p.aliases.length ? `（也可叫：${p.aliases.join('、')}）` : '';
            return `- ${name}${aliases}${sizes ? `：${sizes}` : ''}`;
          });
          return lines.length > 0 ? `可用预设：\n${lines.join('\n')}` : '现在没有配任何预设，直接画就行。';
        } catch (error) {
          return fail('image_presets_failed', error instanceof Error ? error.message : String(error), error);
        }
      },
    }),
  );

  disposers.push(
    register({
      name: 'image_edit',
      description:
        '在他刚发来的那张图上改：加顶帽子、换背景、改细节。只改「这条消息里发来的图」，没带图时它会告诉你先发图。和他从零画一张（image_generate）不是一回事。',
      parameters: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            maxLength: 2000,
            description: '改完之后的整幅画面（不是只写新增的帽子——Qwen 是重画整张，只写「一顶红帽子」会把人和场景丢掉）',
          },
          denoise: {
            type: 'number',
            minimum: 0.2,
            maximum: 0.95,
            description: '改动力度：0.45 只改色调光线主体几乎不动；0.65 换画风清细节主体还在；0.88 才改得动结构。默认 0.65',
          },
          negative: { type: 'string', maxLength: 500, description: '负面提示词，一般不用传' },
          steps: { type: 'integer', minimum: 1, maximum: 80, description: '采样步数，默认 28' },
          seed: { type: 'integer', minimum: 0, maximum: 4294967295, description: '随机种子' },
          wait: { type: 'boolean', description: '是否等到改完再回。只有他明确说「改完再回我」才传 true' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      output,
      timeoutMs: 60_000,
      async execute(/** @type {any} */ input) {
        const allowed = gate();
        if (!allowed.ok) return allowed.reply;

        const turn = /** @type {any} */ (allowed.turn);
        const hasSource = (Array.isArray(turn?.imageRefs) && turn.imageRefs.length > 0) || (Array.isArray(turn?.images) && turn.images.length > 0);
        if (!hasSource) {
          return '这条消息里没带图。改图得先有图：他发一张过来，我在这张上改（从零画是 image_generate，不是这个）。';
        }

        let source = null;
        try {
          source = await options.materializeTurnImage?.(turn);
        } catch (error) {
          return fail('image_edit_source_failed', error instanceof Error ? error.message : String(error), error);
        }
        if (!source?.path) {
          return '这张图我拿不到（宿主没给读附件的口子，降级那份也没落下来）。让他再发一次，或者先当没带图处理。';
        }

        try {
          const result = await runner.submit(
            {
              preset: 'img2img',
              image: source.path,
              prompt: input?.prompt,
              negative: input?.negative,
              steps: input?.steps,
              seed: input?.seed,
              denoise: input?.denoise ?? 0.65,
              wait: input?.wait,
            },
            { ownerId: allowed.ownerId, sessionId: allowed.sessionId },
          );
          return String(result.reply);
        } catch (error) {
          return fail('image_edit_failed', error instanceof Error ? error.message : String(error), error);
        } finally {
          try {
            await source.cleanup?.();
          } catch {
            /* 临时源图删不掉不影响已经提交的任务 */
          }
        }
      },
    }),
  );

  logger?.debug?.(`画图工具已挂载（${config?.baseUrl ?? ''}，模板 ${config?.workflow ?? ''}）`);

  return {
    disposers,
    /** 自检用：不注册也能拿到门与判断 */
    gate,
  };
}
