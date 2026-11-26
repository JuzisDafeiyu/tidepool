"""
本地嵌入服务（Ollama 形态接口）—— 记忆语义召回 / 知识库检索的向量来源

为什么不直接用 Ollama：这台机器上 11434 已经被本地 VLM（`scripts/vlm/server.py`）占了，
再装一个 Ollama 要么抢端口、要么多一份运行时。这里复用 ComfyUI 自带的 Python
（torch + transformers 都已就位），把「文本 → 向量」跑成一个同形态的小服务。

接口（与 Ollama 对齐，`src/memory/embed.ts` 直接能用）：
    GET  /api/tags                    → 探活，返回模型名
    POST /api/embed                   → {"model","input":[...]} → {"embeddings":[[...]]}
    POST /api/embeddings              → {"model","prompt":"..."} → {"embedding":[...]}
    POST /api/generate                → keep_alive 兼容位，直接返回 done

默认模型：BAAI/bge-small-zh-v1.5（中文语义、512 维、CPU 也跑得动）。
换成 bge-m3 只要改 --model，索引会因为维度变化自动重建（见 embed.ts）。
"""

import argparse
import hashlib
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import numpy as np  # noqa: E402
import torch  # noqa: E402
from transformers import AutoModel, AutoTokenizer  # noqa: E402

_lock = threading.Lock()
_state = {
    "model_id": "",
    "pooling": "cls",
    "max_len": 512,
    "device": "cpu",
    "tokenizer": None,
    "model": None,
    "fingerprint": "",
}


def _weight_fingerprint(model) -> str:
    """权重指纹（14 号 借 6）：第一个参数的 sha256 前 16 位。

    换权重文件 / 换量化版时这个值会变，客户端据此识别「同名换权重」，
    不再静默混用旧向量。算不出来就返回空串，客户端会 warn 并退化。
    """
    try:
        first = next(iter(model.state_dict().values()))
        raw = first.detach().cpu().numpy().tobytes()
        return hashlib.sha256(raw).hexdigest()[:16]
    except Exception:
        return ""


def load_model(model_id: str, pooling: str, max_len: int, device: str) -> None:
    print(f"[embed] loading {model_id} on {device} (pooling={pooling})", flush=True)
    tokenizer = AutoTokenizer.from_pretrained(model_id)
    model = AutoModel.from_pretrained(model_id)
    model.eval()
    model.to(device)
    _state.update(
        model_id=model_id,
        pooling=pooling,
        max_len=max_len,
        device=device,
        tokenizer=tokenizer,
        model=model,
        fingerprint=_weight_fingerprint(model),
    )
    dims = embed(["探活"])[0]
    print(f"[embed] ready: {model_id} -> {len(dims)} dims", flush=True)


def embed(texts):
    """批量取向量：L2 归一化后返回（检索时点积即余弦）"""
    tokenizer = _state["tokenizer"]
    model = _state["model"]
    device = _state["device"]

    with _lock, torch.no_grad():
        batch = tokenizer(
            list(texts),
            padding=True,
            truncation=True,
            max_length=_state["max_len"],
            return_tensors="pt",
        )
        batch = {key: value.to(device) for key, value in batch.items()}
        output = model(**batch)
        hidden = output.last_hidden_state

        if _state["pooling"] == "mean":
            mask = batch["attention_mask"].unsqueeze(-1).float()
            pooled = (hidden * mask).sum(1) / mask.sum(1).clamp(min=1e-6)
        else:
            # bge 系列用 CLS 池化（官方推荐），与 sentence-transformers 的默认一致
            pooled = hidden[:, 0]

        normalized = torch.nn.functional.normalize(pooled, p=2, dim=1)
        return normalized.cpu().float().numpy().astype(np.float32).tolist()


def warmup(batch_size: int = 32) -> None:
    """批量预热：真实请求按批进来（客户端 batch=32），单条自检只覆盖单条 forward。

    torch 首次**批量** forward 的一次性开销（线程池 / 内存分配）会落在冷启动的头几个
    请求上，慢过客户端 3 秒超时就表现为 ConnectionResetError、语义召回退回关键词。
    在监听端口前先跑一批，把这条路径提前跑热。
    """
    long_text = "这是一段用于预热的较长文本，模拟真实检索内容，覆盖 padding 与截断路径。" * 8
    texts = ["预热"] * (batch_size - 1) + [long_text]
    embed(texts)
    print(f"[embed] warmed up with {batch_size} texts", flush=True)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 少刷屏
        return

    def _send(self, payload, code=200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            return {}

    def do_GET(self):
        if self.path in ("/api/tags", "/v1/models"):
            return self._send(
                {
                    "models": [
                        {"name": _state["model_id"], "model": _state["model_id"]},
                    ]
                }
            )
        if self.path == "/version":
            # 权重指纹（14 号 借 6）：客户端据此识别「同名换权重」
            return self._send(
                {"model": _state["model_id"], "fingerprint": _state.get("fingerprint", "")}
            )
        return self._send({"error": "not found"}, 404)

    def do_POST(self):
        body = self._read_body()

        if self.path == "/api/embed":
            inputs = body.get("input") or body.get("input_text") or []
            if isinstance(inputs, str):
                inputs = [inputs]
            if not inputs:
                return self._send({"error": "input is empty"}, 400)
            try:
                return self._send({"embeddings": embed(inputs)})
            except Exception as error:  # 模型内部错误也要给结构化响应
                return self._send({"error": str(error)}, 500)

        if self.path == "/api/embeddings":
            prompt = body.get("prompt")
            if not prompt:
                return self._send({"error": "prompt is empty"}, 400)
            try:
                return self._send({"embedding": embed([prompt])[0]})
            except Exception as error:
                return self._send({"error": str(error)}, 500)

        if self.path == "/api/generate":
            # 兼容位：调用方可能带 keep_alive=0 想卸权重；小模型常驻更省事
            return self._send({"model": _state["model_id"], "done": True})

        return self._send({"error": "not found"}, 404)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default=os.environ.get("EMBED_MODEL", "BAAI/bge-small-zh-v1.5"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("EMBED_PORT", "11435")))
    parser.add_argument("--host", default=os.environ.get("EMBED_HOST", "127.0.0.1"))
    parser.add_argument("--pooling", default=os.environ.get("EMBED_POOLING", "cls"), choices=["cls", "mean"])
    parser.add_argument("--max-len", type=int, default=int(os.environ.get("EMBED_MAX_LEN", "512")))
    parser.add_argument(
        "--device",
        default=os.environ.get("EMBED_DEVICE", "cpu"),
        help="cpu / cuda（与 VLM 抢显存时留 cpu）",
    )
    args = parser.parse_args()

    try:
        load_model(args.model, args.pooling, args.max_len, args.device)
    except Exception as error:
        print(f"[embed] 模型加载失败：{error}", file=sys.stderr, flush=True)
        return 1

    # 端口监听前预热：把 torch 首次批量 forward 的开销摊到启动阶段，而不是第一个用户请求
    warmup()

    # 防双绑：Windows 下 HTTPServer 默认 allow_reuse_address=1，会允许两个进程同时 bind
    # 同一端口（请求被随机路由、偶发 fetch failed）。这里显式关掉，让重复启动的第二个实例
    # 在 bind 时直接报「端口被占用」退出，而不是静默双绑。
    ThreadingHTTPServer.allow_reuse_address = False

    try:
        server = ThreadingHTTPServer((args.host, args.port), Handler)
    except OSError as error:
        print(
            f"[embed] 端口 {args.port} 已被占用（{error}），本实例退出，避免双绑",
            file=sys.stderr,
            flush=True,
        )
        return 1

    print(f"[embed] listening http://{args.host}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
