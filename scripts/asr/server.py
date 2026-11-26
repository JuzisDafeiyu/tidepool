"""远程语音转写服务（faster-whisper）

给局域网内另一台机器上的 Node 机器人用：对面把 16k 单声道 wav 字节 POST 过来，
这里转写后回 JSON。推理全部复用同目录的 worker.py，不复制任何模型逻辑。

接口
    GET  /health
         → {"ok":true,"loaded":false,"device":"cuda","computeType":"int8_float16",...}
    POST /transcribe?language=zh&vad=0
         headers: content-type: application/octet-stream
                  x-asr-token: <服务端配了 --token 就必须一致>
         body:    wav 字节（16k 单声道 16-bit PCM）
         → {"ok":true,"text":"...","language":"zh","duration":4.7,"seconds":9.4,"device":"cuda"}
         → {"ok":false,"error":"..."}

为什么用 ThreadingHTTPServer：一次 5 分钟音轨要转几十秒，单线程会把 /health 一起堵住，
对面的启动自检就会误判「服务挂了」。推理本身仍然串行（一把全局锁），health 随时能回。

安全：默认只绑 127.0.0.1；对外必须显式 --host 0.0.0.0，并配 --token + 防火墙限来源 IP。
"""

import argparse
import gc
import json
import os
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

# Windows 嵌入式 Python（带 ._pth）会开 safe_path，脚本目录不进 sys.path，
# 这时 `import worker` 会找不到；显式把同目录补进去，本机 / 普通安装都能跑。
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import worker  # noqa: E402 - 必须在补 sys.path 之后

MAX_BYTES = 20 * 1024 * 1024
LOCK = threading.Lock()
STOP = threading.Event()
ARGS = None
RUNTIME = {'last': time.time()}


def loaded():
    return worker.STATE.get('model') is not None


def idle_seconds():
    return int(max(0, time.time() - RUNTIME['last']))


def bool_param(values, default=True):
    if not values:
        return default
    return str(values[0]).strip().lower() not in ('0', 'false', 'no', 'off')


def unload():
    """空闲卸载：直接丢权重，下次请求重新加载（与本地 worker 的 idleMs 同义）"""
    if not loaded():
        return
    worker.STATE['model'] = None
    worker.STATE['key'] = None
    gc.collect()
    print(f'[asr] 空闲 {idle_seconds()}s，已卸载模型', flush=True)


def idle_loop():
    while not STOP.wait(30):
        if ARGS.idle_minutes <= 0:
            continue
        if idle_seconds() < ARGS.idle_minutes * 60:
            continue
        with LOCK:
            unload()


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        print(f'[asr] {self.address_string()} {fmt % args}', flush=True)

    def _send(self, status, payload):
        raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        if status != 200:
            # 错误响应不读 body，keep-alive 会把下一个请求读歪
            self.close_connection = True
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _authorized(self):
        if not ARGS.token:
            return True
        return self.headers.get('x-asr-token') == ARGS.token

    def do_GET(self):
        if urlparse(self.path).path != '/health':
            self._send(404, {'ok': False, 'error': 'not found'})
            return
        self._send(200, {
            'ok': True,
            'loaded': loaded(),
            'device': ARGS.device,
            'computeType': ARGS.compute_type,
            'model': os.path.basename(ARGS.model.rstrip('\\/')),
            'idleSeconds': idle_seconds(),
        })

    def do_POST(self):
        if urlparse(self.path).path != '/transcribe':
            self._send(404, {'ok': False, 'error': 'not found'})
            return
        if not self._authorized():
            self._send(401, {'ok': False, 'error': 'bad token'})
            return

        length = int(self.headers.get('content-length') or 0)
        if length <= 0:
            self._send(400, {'ok': False, 'error': 'empty body'})
            return
        if length > MAX_BYTES:
            self._send(413, {'ok': False, 'error': 'audio too large'})
            return

        body = self.rfile.read(length)
        query = parse_qs(urlparse(self.path).query)

        tmp = None
        try:
            handle, tmp = tempfile.mkstemp(suffix='.wav', dir=ARGS.tmp)
            with os.fdopen(handle, 'wb') as file:
                file.write(body)

            request = {
                'id': 1,
                'path': tmp,
                'modelDir': ARGS.model,
                'device': ARGS.device,
                'computeType': ARGS.compute_type,
                'cpuThreads': ARGS.threads,
                'language': (query.get('language') or ['zh'])[0],
                'vad': bool_param(query.get('vad')),
            }

            with LOCK:
                reply = worker.handle(request)
                RUNTIME['last'] = time.time()

            reply.pop('id', None)
            self._send(200, reply)
        except Exception as error:  # noqa: BLE001 - 服务不能因为一次请求就退出
            self._send(500, {'ok': False, 'error': f'{type(error).__name__}: {error}'})
        finally:
            if tmp and os.path.exists(tmp):
                try:
                    os.remove(tmp)
                except OSError:
                    pass


def main():
    global ARGS, STOP

    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except AttributeError:
        pass

    parser = argparse.ArgumentParser(description='远程语音转写服务（faster-whisper）')
    parser.add_argument('--host', default='127.0.0.1', help='绑定地址；对外必须显式 0.0.0.0')
    parser.add_argument('--port', type=int, default=9881)
    parser.add_argument('--model', required=True, help='faster-whisper 模型目录（本机绝对路径）')
    parser.add_argument('--device', default='cuda', choices=['cuda', 'cpu'])
    parser.add_argument('--compute-type', dest='compute_type', default='int8_float16')
    parser.add_argument('--threads', type=int, default=4, help='CPU 线程数（退回 CPU 时生效）')
    parser.add_argument('--token', default='', help='共享口令；配了就必须带 x-asr-token')
    parser.add_argument('--idle-minutes', dest='idle_minutes', type=int, default=10,
                        help='空闲多久卸载模型，0 = 不卸载')
    parser.add_argument('--tmp', default='', help='临时目录；留空用系统临时目录')
    ARGS = parser.parse_args()
    if not ARGS.tmp:
        ARGS.tmp = tempfile.gettempdir()

    model_dir = os.path.abspath(ARGS.model)
    if not os.path.isdir(model_dir):
        raise SystemExit(f'模型目录不存在：{model_dir}')
    manifest = os.path.join(model_dir, 'model.bin')
    if not os.path.exists(manifest):
        raise SystemExit(f'模型不完整：{manifest} 不在')
    ARGS.model = model_dir

    RUNTIME['last'] = time.time()
    threading.Thread(target=idle_loop, daemon=True).start()

    server = ThreadingHTTPServer((ARGS.host, ARGS.port), Handler)
    print(
        f'[asr] 监听 http://{ARGS.host}:{ARGS.port}  device={ARGS.device}  '
        f'compute={ARGS.compute_type}  token={"有" if ARGS.token else "无"}',
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('[asr] 收到中断，退出', flush=True)
    finally:
        STOP.set()
        server.server_close()


if __name__ == '__main__':
    main()
