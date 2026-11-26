#!/usr/bin/env python3
"""
Laya 真模型服务（System 1 决策引擎，给文本打情绪分）

接口（和 src/persona/laya.ts 约定一致）：
  POST /score
  请求：{"text": "要打分的文本"}
  响应：{"score": -3.0 ~ 3.0, "reason": "可选"}

  GET /health → {"ok": true}

起服务（用独立 venv，别用 ComfyUI 的 Python312）：
  .venv-laya\\Scripts\\python.exe scripts/laya/server.py
然后 .env 里开 PERSONA_LAYA_ENABLED=true
（PERSONA_LAYA_URL 默认就是 http://127.0.0.1:8765/score）

依赖：pip install laya（会带 torch / transformers）
注意：`score` 返回结构官方文档没公开字段名，这里做了防御式取值
     （dict / 对象 / 整数序号 / 标签 / 概率数组都认）。第一次跑请开
     LAYA_DEBUG=1 看原始返回，确认序号基准。
"""
import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer

try:
    from laya import Router
except Exception:  # noqa: BLE001 - 没装时也要能起 /health 看状态
    Router = None

PORT = int(os.environ.get("LAYA_PORT", "8765"))
DEBUG = (os.environ.get("LAYA_DEBUG", "") or "").strip() not in ("", "0", "false")

# 7 档有序：从最负面 → 最正面；下标 i 映射成分值 i - 3（-3 ~ +3）
CRITERIA = [
    "非常难过 / 痛苦",
    "比较难过",
    "有点低落",
    "平静 / 中性",
    "有点开心",
    "比较开心",
    "非常开心 / 治愈",
]

_router = None
_debugged = False


def get_router():
    global _router
    if _router is None:
        if Router is None:
            raise RuntimeError("laya 没装：先 .venv-laya\\Scripts\\pip.exe install laya")
        # 优先用本地模型目录（curl 下好的 multilingual/，绕开 HF 的 Xet 下载卡死）
        model_dir = os.environ.get("LAYA_MODEL_DIR", "data/laya-multilingual")
        if os.path.isdir(model_dir):
            print(f"[laya] 用本地模型目录：{os.path.abspath(model_dir)}", flush=True)
            _router = Router(models={"multilingual": os.path.abspath(model_dir)}, default="multilingual")
        else:
            print(f"[laya] 本地目录 {model_dir!r} 不存在，从 HF 下载（首次很慢）", flush=True)
            _router = Router(preload=True)
    return _router


def _extract(value, criteria):
    """把各种可能的返回结构映射成 0..len-1 的序号；认不出返回 None。"""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(round(value))
    if isinstance(value, str):
        if value in criteria:
            return criteria.index(value)
        try:
            return int(round(float(value)))
        except ValueError:
            return None
    if isinstance(value, (list, tuple)):
        # 可能是各档概率 → 取最大
        try:
            probs = [float(x) for x in value]
            return max(range(len(probs)), key=lambda i: probs[i])
        except Exception:  # noqa: BLE001
            return None
    if isinstance(value, dict):
        if "index" in value:
            try:
                return int(value["index"])
            except Exception:  # noqa: BLE001
                return None
        label = value.get("label") or value.get("choice")
        if isinstance(label, str) and label in criteria:
            return criteria.index(label)
        # 有时是 {"scores": [...]}
        if "scores" in value:
            return _extract(value["scores"], criteria)
    return None


def score_of(text: str) -> float:
    """打一次分：返回 -3.0 ~ 3.0。"""
    global _debugged
    router = get_router()
    result = router.predict(
        text,
        {
            "mood": {
                "type": "score",
                "instructions": "这段内容的情绪是积极还是消极？按从最负面到最正面选一档。",
                "criteria": CRITERIA,
            }
        },
    )
    if DEBUG and not _debugged:
        _debugged = True
        try:
            print(f"[laya 调试] raw result = {result!r}", flush=True)
        except Exception:  # noqa: BLE001
            pass

    # 真实返回：{"answers": {"mood": {"score": <float 0..6>, "probabilities": {...}}}}
    # score 是 [0, len-1] 的连续值（不是 index），映射到 -3~+3 要减中间档 3。
    value = None
    try:
        value = result["answers"]["mood"]["score"]
    except (TypeError, KeyError, IndexError):
        pass
    if value is None:
        try:
            value = result["mood"]["score"]
        except (TypeError, KeyError, IndexError):
            pass
    if value is None:
        for attr in ("answers", "results", "outputs", "scores", "data"):
            container = result.get(attr) if isinstance(result, dict) else getattr(result, attr, None)
            if container is None:
                continue
            sub = container.get("mood") if isinstance(container, dict) else getattr(container, "mood", None)
            if isinstance(sub, dict) and "score" in sub:
                value = sub["score"]
                break
            if isinstance(sub, (int, float)) and not isinstance(sub, bool):
                value = sub
                break
    if value is None:
        value = result.get("mood") if isinstance(result, dict) else getattr(result, "mood", None)

    # 连续分（推荐路径）：[0, len-1] → [-3, +3]
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        idx = max(0.0, min(len(CRITERIA) - 1, float(value)))
        return round(idx - (len(CRITERIA) - 1) / 2, 2)

    # 兜底：标签 / 离散 index / 概率数组
    index = _extract(value, CRITERIA)
    if index is None or index < 0 or index >= len(CRITERIA):
        return 0.0
    return float(index - (len(CRITERIA) - 1) / 2)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # 安静点，别刷屏
        return

    def _json(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/health"):
            self._json(200, {"ok": Router is not None, "model": "laya"})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        if not self.path.startswith("/score"):
            self._json(404, {"error": "not found"})
            return

        try:
            length = int(self.headers.get("content-length", "0") or "0")
        except ValueError:
            length = 0
        raw = self.rfile.read(length) if length > 0 else b"{}"

        try:
            text = str(json.loads(raw).get("text", ""))
        except Exception:  # noqa: BLE001
            self._json(400, {"error": "body 不是合法 JSON"})
            return

        if not text.strip():
            self._json(200, {"score": 0.0, "reason": "空文本"})
            return

        if Router is None:
            self._json(500, {"error": "laya 没装（先 .venv-laya\\Scripts\\pip.exe install laya）"})
            return

        try:
            score = score_of(text[:1000])
            self._json(200, {"score": score, "reason": "laya"})
        except Exception as error:  # noqa: BLE001
            self._json(500, {"error": str(error)[:200]})


def main():
    print(f"[laya 真模型] 启动中… port={PORT}（首次会下载/加载权重，慢正常）", flush=True)
    if Router is None:
        print("[laya 真模型] 警告：laya 没装，/score 会返回 500；先 pip install laya", flush=True)
    else:
        get_router()  # 预加载，别让第一次请求等太久
        print(f"[laya 真模型] 已就绪：http://127.0.0.1:{PORT}/score", flush=True)
    HTTPServer(("127.0.0.1", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
