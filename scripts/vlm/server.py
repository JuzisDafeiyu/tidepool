"""本地 VLM 服务（Ollama + OpenAI 双兼容）

为什么不用 Ollama：安装包在 GitHub，这台机器直连被重置、代理只有 31KB/s。
模型权重走 ModelScope（实测 30MB/s），推理用 Comfy 自带 torch（CUDA 12.8），
所以自己起一个只做一件事的小服务，接口对齐 `src/video/vlm.ts` 的两种形态。

接口：
    GET  /api/tags                 → 探活（video-check 用）
    POST /api/chat                 → Ollama 形态（images 传 base64）
    POST /api/generate             → 只处理 keep_alive=0：把权重挪回内存，让出显存
    GET  /v1/models                → OpenAI 形态探活
    POST /v1/chat/completions      → OpenAI 形态（image_url 传 data URI）

用法：
    data\\tools\\vlm-venv\\Scripts\\python.exe scripts\\vlm\\server.py --model data/models/Qwen3-VL-4B-Instruct --port 11434

只用标准库 + torch + transformers + PIL，不联网、不上传。
"""

import argparse
import base64
import gc
import io
import json
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import torch
from PIL import Image

MODEL = None
PROCESSOR = None
MODEL_DIR = ''
MODEL_NAME = ''
DEVICE = 'cuda'
LOCK = threading.Lock()


def load_model(model_dir, model_name):
    """加载模型到 GPU（bf16）；显存不够时抛出，由调用方报错"""
    global MODEL, PROCESSOR, MODEL_DIR, MODEL_NAME

    from transformers import AutoProcessor

    try:
        from transformers import AutoModelForImageTextToText as ModelClass
    except ImportError:  # 旧版 transformers 没有这个 auto 类
        from transformers import Qwen3VLForConditionalGeneration as ModelClass

    print(f'[vlm] 加载 {model_dir} ...', flush=True)
    started = time.time()

    PROCESSOR = AutoProcessor.from_pretrained(model_dir, local_files_only=True)
    # 不用 device_map（那要额外装 accelerate）：先放内存，再整体搬到显卡
    MODEL = ModelClass.from_pretrained(
        model_dir,
        dtype=torch.bfloat16,
        attn_implementation='sdpa',
        local_files_only=True,
    )
    MODEL.to(DEVICE)
    MODEL.eval()
    MODEL_DIR = model_dir
    MODEL_NAME = model_name
    print(f'[vlm] 加载完成 {round(time.time() - started, 1)}s', flush=True)


def unload():
    """让出显存：直接卸掉权重（挪到内存太慢，还容易把内存挤爆），下次请求重新加载"""
    global MODEL
    with LOCK:
        if MODEL is None:
            return
        print('[vlm] keep_alive=0，卸载权重并释放显存', flush=True)
        MODEL = None
        gc.collect()
        torch.cuda.empty_cache()
        print(
            f'[vlm] 已释放，显存占用 {round(torch.cuda.memory_reserved() / 1024 ** 3, 1)}GB',
            flush=True,
        )


def decode_image(data_uri_or_b64):
    raw = data_uri_or_b64.strip()
    if raw.startswith('data:'):
        raw = raw.split(',', 1)[1]
    return Image.open(io.BytesIO(base64.b64decode(raw))).convert('RGB')


def build_messages(prompt, image):
    """Qwen3-VL 的 chat template 形式；image 传 PIL 对象"""
    return [
        {
            'role': 'user',
            'content': [
                {'type': 'image', 'image': image},
                {'type': 'text', 'text': prompt},
            ],
        }
    ]


def generate(prompt, image, max_new_tokens=320):
    """一次前向；串行执行，避免并发把显存顶爆"""
    global MODEL

    with LOCK:
        if MODEL is None:
            load_model(MODEL_DIR, MODEL_NAME)
        messages = build_messages(prompt, image)

        # 新版 transformers 直接把 PIL 交给 apply_chat_template；
        # 老版本走 qwen_vl_utils 抽视觉输入，两条路都试一次
        try:
            inputs = PROCESSOR.apply_chat_template(
                messages,
                tokenize=True,
                add_generation_prompt=True,
                return_dict=True,
                return_tensors='pt',
            )
        except Exception:
            from qwen_vl_utils import process_vision_info

            text = PROCESSOR.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
            images, videos = process_vision_info(messages)
            inputs = PROCESSOR(
                text=[text], images=images, videos=videos, return_tensors='pt', padding=True
            )

        inputs = inputs.to(DEVICE)
        prompt_tokens = inputs['input_ids'].shape[1]

        with torch.inference_mode():
            output = MODEL.generate(
                **inputs,
                max_new_tokens=int(max_new_tokens),
                do_sample=False,
            )

        text = PROCESSOR.batch_decode(
            output[:, prompt_tokens:], skip_special_tokens=True, clean_up_tokenization_spaces=False
        )[0]

        del inputs, output
        return text.strip()


def collect_request(body):
    """从两种请求体里抽出 (prompt, image, max_tokens)"""
    if 'messages' in body:  # Ollama /api/chat 与 OpenAI 共用
        messages = body.get('messages') or []
        prompt_parts = []
        image = None

        for message in messages:
            # Ollama 把图片放在 message.images，与 content 类型无关，先取
            for raw in message.get('images') or []:
                image = decode_image(raw)

            content = message.get('content')
            if isinstance(content, str):
                prompt_parts.append(content)
                continue
            if not isinstance(content, list):
                continue

            for part in content:
                kind = part.get('type')
                if kind == 'text':
                    prompt_parts.append(part.get('text', ''))
                elif kind == 'image_url':
                    url = part.get('image_url', {}).get('url', '')
                    if url:
                        image = decode_image(url)
                elif kind == 'image':
                    value = part.get('image')
                    if isinstance(value, str):
                        image = decode_image(value)

        prompt = '\n'.join(item for item in prompt_parts if item).strip()
        max_tokens = body.get('max_tokens') or (body.get('options') or {}).get('num_predict') or 320
        return prompt, image, max_tokens

    # /api/generate 的 prompt 形态（只有 keep_alive 用得到，不生成）
    return (body.get('prompt') or '').strip(), None, 320


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):  # 压掉逐请求访问日志
        return

    def _json(self, status, payload):
        raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _body(self):
        length = int(self.headers.get('Content-Length') or 0)
        if length <= 0:
            return {}
        return json.loads(self.rfile.read(length).decode('utf-8'))

    def do_GET(self):
        if self.path in ('/api/tags', '/v1/models'):
            self._json(
                200,
                {
                    'models': [{'name': MODEL_NAME, 'model': MODEL_NAME}],
                    'data': [{'id': MODEL_NAME, 'object': 'model'}],
                },
            )
            return
        if self.path == '/health':
            self._json(200, {'ok': True, 'loaded': MODEL is not None, 'device': DEVICE})
            return
        self._json(404, {'error': 'not found'})

    def do_POST(self):
        try:
            body = self._body()
        except Exception as error:  # noqa: BLE001
            self._json(400, {'error': f'bad json: {error}'})
            return

        # 让出显存：真把权重挪回内存
        if self.path == '/api/generate' and body.get('keep_alive') == 0:
            threading.Thread(target=unload, daemon=True).start()
            self._json(200, {'response': '', 'done': True})
            return

        if self.path not in ('/api/chat', '/v1/chat/completions'):
            self._json(404, {'error': 'not found'})
            return

        prompt, image, max_tokens = collect_request(body)
        if not prompt:
            self._json(400, {'error': 'empty prompt'})
            return
        if image is None:
            self._json(400, {'error': 'missing image'})
            return

        started = time.time()
        try:
            text = generate(prompt, image, max_tokens)
        except torch.cuda.OutOfMemoryError:
            torch.cuda.empty_cache()
            self._json(507, {'error': 'CUDA out of memory'})
            return
        except Exception as error:  # noqa: BLE001
            print(f'[vlm] 生成失败：{type(error).__name__}: {error}', flush=True)
            self._json(500, {'error': f'{type(error).__name__}: {error}'})
            return

        seconds = round(time.time() - started, 1)
        print(f'[vlm] {seconds}s → {len(text)} 字', flush=True)

        if self.path == '/api/chat':
            self._json(
                200,
                {
                    'model': MODEL_NAME,
                    'message': {'role': 'assistant', 'content': text},
                    'done': True,
                },
            )
            return

        self._json(
            200,
            {
                'id': f'chatcmpl-{uuid.uuid4().hex[:12]}',
                'object': 'chat.completion',
                'created': int(time.time()),
                'model': MODEL_NAME,
                'choices': [
                    {
                        'index': 0,
                        'message': {'role': 'assistant', 'content': text},
                        'finish_reason': 'stop',
                    }
                ],
                'usage': {'prompt_tokens': 0, 'completion_tokens': 0, 'total_tokens': 0},
            },
        )


def main():
    global MODEL_DIR, MODEL_NAME, DEVICE

    parser = argparse.ArgumentParser()
    parser.add_argument('--model', default='data/models/Qwen3-VL-4B-Instruct')
    parser.add_argument('--name', default='Qwen3-VL-4B-Instruct')
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=11434)
    parser.add_argument('--cpu', action='store_true', help='没有显卡时用 CPU 跑（很慢，仅验证）')
    parser.add_argument('--lazy', action='store_true', help='启动时不加载，等第一个请求')
    args = parser.parse_args()

    MODEL_DIR = args.model
    MODEL_NAME = args.name
    DEVICE = 'cpu' if args.cpu else 'cuda'

    if not args.cpu and not torch.cuda.is_available():
        print('[vlm] 没有可用 CUDA，改用 CPU（会很慢）', flush=True)
        DEVICE = 'cpu'

    if not args.lazy:
        load_model(MODEL_DIR, MODEL_NAME)

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f'[vlm] listening http://{args.host}:{args.port}（{MODEL_NAME} / {DEVICE}）', flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
