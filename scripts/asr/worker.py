"""本地语音转写 worker（faster-whisper）

一次性加载模型，之后按行读 JSON、按行写 JSON：
    请求  {"id":1,"path":"...wav","modelDir":"...","computeType":"int8","cpuThreads":4,"language":"zh","device":"cpu"}
    响应  {"id":1,"ok":true,"text":"...","language":"zh","duration":4.7,"seconds":9.4,"loadSeconds":7.9,"device":"cpu"}

为什么要常驻进程：large-v3 光加载就要 8 秒、占 1.5G 内存，
每条语音重启一次完全不现实。Node 侧空闲 15 分钟会把它关掉。

device 可选 cpu / cuda（cuda 需要 nvidia-cublas-cu12 + nvidia-cudnn-cu12）：
GPU 跑了一条视频的 60 秒音频不到 10 秒，CPU 要 2 分钟；起不来或编码时缺库
就自动退回 CPU 并把原因写进 deviceFallback，绝不让整条转写失败。

只用标准库 + numpy + faster_whisper；不联网、不上传。
"""

import json
import os
import sys
import time
import wave

import numpy as np

STATE = {'model': None, 'key': None}

# ctranslate2 按 DLL 名字找 cublas64_12.dll / cudnn_*.dll，pip 装的 nvidia-* 包放在
# site-packages/nvidia/<组件>/bin，必须显式加进 DLL 搜索路径，否则一编码就报缺库
_DLL_DIRS = []


def prepare_cuda_dlls():
    global _DLL_DIRS
    if _DLL_DIRS:
        return _DLL_DIRS

    roots = [os.path.join(sys.prefix, 'Lib', 'site-packages')]
    try:
        import site

        roots.extend(site.getsitepackages())
    except Exception:  # noqa: BLE001 - 拿不到就只用 sys.prefix
        pass

    for root in dict.fromkeys(roots):
        nvidia = os.path.join(root, 'nvidia')
        if not os.path.isdir(nvidia):
            continue
        for name in sorted(os.listdir(nvidia)):
            bin_dir = os.path.join(nvidia, name, 'bin')
            if not os.path.isdir(bin_dir):
                continue
            try:
                os.add_dll_directory(bin_dir)
            except (AttributeError, OSError):
                pass
            os.environ['PATH'] = bin_dir + os.pathsep + os.environ.get('PATH', '')
            _DLL_DIRS.append(bin_dir)

    return _DLL_DIRS


def is_cuda_lib_error(error):
    text = f'{type(error).__name__}: {error}'.lower()
    return any(word in text for word in ('cublas', 'cudnn', 'cuda', 'dll', 'library'))


def load_model(model_dir, compute_type, cpu_threads, device='cpu'):
    from faster_whisper import WhisperModel

    if device == 'cuda':
        prepare_cuda_dlls()

    started = time.time()
    kwargs = {
        'device': device,
        'compute_type': compute_type,
    }
    # cpu_threads 只对 CPU 有意义；GPU 上给了也无害，但没必要
    if device != 'cuda':
        kwargs['cpu_threads'] = cpu_threads

    model = WhisperModel(model_dir, **kwargs)
    return model, round(time.time() - started, 1)


def read_wav(path):
    """读 16k 单声道浮点音频；不是 16k 就线性重采样（whisper 只认 16k）"""
    with wave.open(path, 'rb') as handle:
        frames = handle.readframes(handle.getnframes())
        rate = handle.getframerate()
        channels = handle.getnchannels()
        width = handle.getsampwidth()

    if width != 2:
        raise ValueError('only 16-bit pcm wav is supported')

    audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        audio = audio.reshape(-1, channels).mean(axis=1)

    if rate != 16000 and len(audio) > 1:
        target = int(round(len(audio) * 16000 / rate))
        audio = np.interp(
            np.linspace(0, len(audio) - 1, target),
            np.arange(len(audio)),
            audio,
        ).astype(np.float32)

    return audio


def run_transcribe(model, audio, request):
    started = time.time()
    language = request.get('language') or None
    segments, info = model.transcribe(
        audio,
        language=None if language in (None, '', 'auto') else language,
        beam_size=5,
        # 人声默认开 VAD；视频音轨（唱歌 / BGM）由请求方显式关掉，
        # 否则整段会被判成非语音、转写结果为空
        vad_filter=bool(request.get('vad', True)),
        condition_on_previous_text=False,
    )
    text = ''.join(segment.text for segment in segments).strip()
    return text, info, round(time.time() - started, 1)


def handle(request):
    response = {'id': request.get('id')}
    try:
        model_dir = request['modelDir']
        device = str(request.get('device') or 'cpu').lower()
        if device not in ('cpu', 'cuda'):
            device = 'cpu'
        threads = int(request.get('cpuThreads', 4))
        compute_type = request.get('computeType') or ('int8' if device == 'cpu' else 'float16')
        key = (model_dir, device, compute_type)

        audio = read_wav(request['path'])

        if STATE['model'] is None or STATE['key'] != key:
            try:
                model, load_seconds = load_model(model_dir, compute_type, threads, device)
            except Exception as error:  # noqa: BLE001 - GPU 起不来就退回 CPU
                if device != 'cuda':
                    raise
                fallback = f'{type(error).__name__}: {error}'
                model, load_seconds = load_model(model_dir, 'int8', threads, 'cpu')
                response['deviceFallback'] = fallback[:300]
                device, compute_type = 'cpu', 'int8'
                key = (model_dir, device, compute_type)
            STATE['model'] = model
            STATE['key'] = key
            response['loadSeconds'] = load_seconds

        try:
            text, info, seconds = run_transcribe(STATE['model'], audio, request)
        except Exception as error:  # noqa: BLE001
            # 实测有「模型能加载、一编码就报 cublas64_12.dll 缺失」的情况：
            # 只有这种缺库错误才退回 CPU 重来一次，其它错误照原样抛给 Node
            if device != 'cuda' or not is_cuda_lib_error(error):
                raise
            fallback = f'{type(error).__name__}: {error}'
            model, load_seconds = load_model(model_dir, 'int8', threads, 'cpu')
            STATE['model'] = model
            STATE['key'] = (model_dir, 'cpu', 'int8')
            device = 'cpu'
            response['deviceFallback'] = fallback[:300]
            response['loadSeconds'] = load_seconds
            text, info, seconds = run_transcribe(model, audio, request)

        response.update(
            ok=True,
            text=text,
            language=info.language,
            device=device,
            duration=round(len(audio) / 16000, 2),
            seconds=seconds,
        )
    except Exception as error:  # noqa: BLE001 - 任何异常都要回给 Node，不能让 worker 静默退出
        response.update(ok=False, error=f'{type(error).__name__}: {error}')
    return response


def main():
    # 保证输出是 UTF-8 的 UTF-8 行，不受控制台代码页影响
    try:
        sys.stdin.reconfigure(encoding='utf-8')
        sys.stdout.reconfigure(encoding='utf-8')
    except AttributeError:
        pass

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            continue

        if request.get('op') == 'exit':
            break

        response = handle(request)
        sys.stdout.write(json.dumps(response, ensure_ascii=False) + '\n')
        sys.stdout.flush()


if __name__ == '__main__':
    main()
