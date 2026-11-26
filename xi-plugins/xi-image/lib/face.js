// @ts-check
/**
 * 真人脸检测（等价搬自旧栈 `src/image/face.ts`）
 *
 * 规则是「**只拒绝真人脸，二次元放行**」，所以判定必须区分照片和画。
 * 旧栈实测 OpenCV Haar 对动漫脸误检严重（赛博朋克猫被判成真人），
 * 改用 mediapipe BlazeFace（真实人脸训练，二次元召回极低）+ 纹理校验两层。
 *
 * **检测器不可用时不放行**：没法保证「不碰真人」就干脆不接这张图。
 * 这条是护栏，不是可用性问题——坏掉的时候应该拒绝，而不是「先过了再说」。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * @typedef {{ok:boolean, faces:number, realFaces:number, reason?:string}} FaceCheckResult
 * @typedef {{imagePath:string, pythonPath:string, scriptPath:string, timeoutMs:number, logger:any}} FaceCheckOptions
 */

/** 从脚本输出里抠出 JSON（前面可能混有依赖库的日志） */
function parseJson(text) {
  const value = String(text ?? '');
  const start = value.indexOf('{');
  const end = value.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(value.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * 检测图片里有没有真人脸
 *
 * 返回值里 `ok=false` 表示「**没能完成检测**」，调用方应当**拒绝**，而不是放行。
 *
 * @param {FaceCheckOptions} options
 * @returns {Promise<FaceCheckResult>}
 */
export async function checkRealFace(options) {
  const { imagePath, pythonPath, scriptPath, timeoutMs, logger } = options;

  try {
    const { stdout } = await run(pythonPath, [scriptPath, imagePath], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });

    const parsed = /** @type {any} */ (parseJson(stdout));
    if (!parsed) {
      logger?.warn?.(`人脸检测输出无法解析：${String(stdout).slice(0, 200)}`);
      return { ok: false, faces: 0, realFaces: 0, reason: '检测脚本没返回结果' };
    }
    if (!parsed.ok) {
      return { ok: false, faces: 0, realFaces: 0, reason: parsed.error ?? '检测失败' };
    }
    return {
      ok: true,
      faces: Number(parsed.faces ?? 0),
      realFaces: Number(parsed.realFaces ?? 0),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger?.warn?.(`人脸检测执行失败：${message}`);
    return {
      ok: false,
      faces: 0,
      realFaces: 0,
      reason: /ENOENT/i.test(message) ? '找不到 Python 或检测脚本' : message.slice(0, 120),
    };
  }
}