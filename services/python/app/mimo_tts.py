"""MiMo-V2.5-TTS-VoiceClone 在线适配器（紧急需求 #468，V1.9.JinJi）。

官方契约（mimo.mi.com/docs/en-US/api/audio/tts-post）：
- POST ``{base}/v1/chat/completions``（官方 base 预填 ``https://api.xiaomimimo.com/v1``，这里自动避免双 ``/v1``）
- header ``api-key: <key>`` + ``Content-Type: application/json``
- body 的 ``messages`` 里 **assistant** 角色的 content 才是要朗读的文本；
  ``audio.voice`` 传 ``data:<mime>;base64,<样本>``，样本只支持 wav/mp3，Base64 后 ≤ 10MB
- 响应 ``choices[0].message.audio.data`` 为 Base64 音频（format=wav）

安全边界：本模块不打印/返回 API Key、参考音或旁白正文；错误只含状态码与可读原因。
"""

from __future__ import annotations

import base64
import json
import logging
import shutil
import subprocess
import tempfile
import time
import wave
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

DEFAULT_BASE_URL = 'https://api.xiaomimimo.com/v1'
MODEL = 'mimo-v2.5-tts-voiceclone'
MAX_BASE64_BYTES = 10 * 1024 * 1024  # 官方：Base64 编码后的字符串不超过 10MB
SUPPORTED_REFERENCE_FORMATS = {'.wav': 'audio/wav', '.mp3': 'audio/mpeg'}
DEFAULT_TIMEOUT_SECONDS = 600
MAX_RETRIES = 2
RETRY_BACKOFF_SECONDS = (0.5, 1.5)
_RETRYABLE_STATUS = {429, 500, 502, 503, 504}


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

logger = logging.getLogger(__name__)


class MimoTtsError(Exception):
    """带稳定错误码的在线 TTS 失败；message 可直接展示给用户（不含凭据/正文）。"""

    def __init__(self, code: str, message: str, *, status: int | None = None, retryable: bool = False):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.retryable = retryable


def normalize_base_url(value: str) -> str:
    """去掉尾部斜杠；不做网络请求。"""
    base = (value or '').strip().rstrip('/')
    if not base:
        raise MimoTtsError('mimo_config', '缺少 MiMo 服务地址（Base URL）')
    return base


def chat_completions_url(value: str) -> str:
    """官方 base 通常已带 /v1；没有时补一次，绝不出现 /v1/v1。"""
    base = normalize_base_url(value)
    if base.endswith('/v1'):
        return f'{base}/chat/completions'
    return f'{base}/v1/chat/completions'


def _convert_to_wav(source: Path) -> bytes:
    ffmpeg = shutil.which('ffmpeg')
    if not ffmpeg:
        raise MimoTtsError('mimo_reference', '参考音频不是 WAV/MP3，且本机找不到 ffmpeg 无法转换')
    with tempfile.TemporaryDirectory() as temp_dir:
        target = Path(temp_dir) / 'reference.wav'
        try:
            subprocess.run(
                [ffmpeg, '-y', '-v', 'error', '-i', str(source), '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', str(target)],
                check=True, capture_output=True, timeout=120,
            )
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as exc:
            raise MimoTtsError('mimo_reference', '参考音频转换失败：请提供可解码的 WAV/MP3 样本') from exc
        return target.read_bytes()


def build_reference_data_uri(reference_audio: Path) -> str:
    """WAV/MP3 直接用；其他格式本地 ffmpeg 转 WAV；Base64 后超 10MB 直接拒绝。"""
    path = Path(reference_audio)
    if not path.is_file():
        raise MimoTtsError('mimo_reference', '参考音频不存在，请先上传声音样本')
    suffix = path.suffix.lower()
    if suffix in SUPPORTED_REFERENCE_FORMATS:
        mime = SUPPORTED_REFERENCE_FORMATS[suffix]
        data = path.read_bytes()
    else:
        mime = 'audio/wav'
        data = _convert_to_wav(path)
    if not data:
        raise MimoTtsError('mimo_reference', '参考音频为空')
    encoded = base64.b64encode(data).decode('ascii')
    if len(encoded) > MAX_BASE64_BYTES:
        raise MimoTtsError('mimo_reference_too_large', '参考音频经 Base64 编码后超过 10MB 上限，请换更短的样本')
    return f'data:{mime};base64,{encoded}'


def _api_error(status: int) -> MimoTtsError:
    if status in (401, 403):
        return MimoTtsError('mimo_credential', 'MiMo 凭据无效或没有权限（请检查 API Key 与服务地址）', status=status)
    if status == 429:
        return MimoTtsError('mimo_rate_limit', 'MiMo 请求过于频繁（429），请稍后重试或降低并发', status=status, retryable=True)
    if status in _RETRYABLE_STATUS:
        return MimoTtsError('mimo_server', f'MiMo 服务暂时不可用（HTTP {status}），请稍后重试', status=status, retryable=True)
    if status == 404:
        return MimoTtsError('mimo_endpoint', 'MiMo 接口不存在（HTTP 404）：请检查服务地址是否为官方地址', status=status)
    return MimoTtsError('mimo_bad_request', f'MiMo 请求被拒绝（HTTP {status}）：请检查模型与请求参数', status=status)


def _post_json(url: str, api_key: str, payload: dict, timeout_seconds: float, opener) -> dict:
    body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
    request = Request(url, data=body, headers={'api-key': api_key, 'Content-Type': 'application/json'})
    with opener.open(request, timeout=timeout_seconds) as response:
        raw = response.read()
    try:
        decoded = json.loads(raw.decode('utf-8'))
    except (ValueError, UnicodeDecodeError) as exc:
        raise MimoTtsError('mimo_bad_response', 'MiMo 返回了无法解析的响应') from exc
    if not isinstance(decoded, dict):
        raise MimoTtsError('mimo_bad_response', 'MiMo 返回了意外的响应结构')
    return decoded


def _decode_audio(decoded: dict) -> tuple[bytes, dict]:
    choices = decoded.get('choices')
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        raise MimoTtsError('mimo_bad_response', 'MiMo 响应缺少 choices')
    choice = choices[0]
    finish_reason = choice.get('finish_reason')
    if finish_reason == 'content_filter':
        raise MimoTtsError('mimo_content_rejected', 'MiMo 内容审核未通过，本次旁白被拒绝，请调整文本后重试')
    message = choice.get('message')
    audio = message.get('audio') if isinstance(message, dict) else None
    data = audio.get('data') if isinstance(audio, dict) else None
    if not isinstance(data, str) or not data:
        raise MimoTtsError('mimo_bad_response', 'MiMo 响应缺少音频数据')
    try:
        audio_bytes = base64.b64decode(data)
    except (ValueError, TypeError) as exc:
        raise MimoTtsError('mimo_bad_response', 'MiMo 返回的音频不是合法 Base64') from exc
    if len(audio_bytes) < 44 or audio_bytes[:4] != b'RIFF' or audio_bytes[8:12] != b'WAVE':
        raise MimoTtsError('mimo_invalid_audio', 'MiMo 返回的音频损坏或不是 WAV 格式')
    return audio_bytes, decoded


def _audio_duration_seconds(path: Path) -> float:
    try:
        with wave.open(str(path), 'rb') as handle:
            return handle.getnframes() / handle.getframerate()
    except (wave.Error, ZeroDivisionError, OSError):
        return 0.0


def synthesize(
    *,
    base_url: str,
    api_key: str,
    text: str,
    reference_audio: Path,
    output: Path,
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
    opener=None,
) -> dict:
    """调用 MiMo 在线克隆；成功返回原字段 + 少量元数据，失败抛 MimoTtsError。

    对 429/5xx/网络/超时做有限重试（最多 MAX_RETRIES 次，指数式退避）；
    401/403/4xx/内容拒绝不重试。不会记录 key 或音频正文。
    """
    key = (api_key or '').strip()
    if not key:
        raise MimoTtsError('mimo_config', '缺少 MiMo API Key，请先在设置中配置')
    text = (text or '').strip()
    if not text:
        raise MimoTtsError('mimo_bad_request', '旁白文本为空，无法合成')
    url = chat_completions_url(base_url)
    voice_uri = build_reference_data_uri(reference_audio)
    payload = {
        'model': MODEL,
        'messages': [
            {'role': 'user', 'content': ''},
            {'role': 'assistant', 'content': text},
        ],
        'audio': {'format': 'wav', 'voice': voice_uri},
    }
    client = opener or build_opener(_NoRedirect())
    attempt = 0
    while True:
        try:
            decoded = _post_json(url, key, payload, timeout_seconds, client)
            audio_bytes, meta = _decode_audio(decoded)
            break
        except HTTPError as exc:
            error = _api_error(exc.code)
            # HTTPError 的 body 不读、不回显，避免把服务端内容或凭据带进日志。
            if not error.retryable or attempt >= MAX_RETRIES:
                raise error from exc
        except URLError as exc:
            reason = getattr(exc, 'reason', None)
            if isinstance(reason, TimeoutError) or 'timed out' in str(reason).lower():
                error = MimoTtsError('mimo_timeout', '连接 MiMo 服务超时，请检查网络后重试', retryable=True)
            else:
                error = MimoTtsError('mimo_network', '连接 MiMo 服务失败，请检查网络与服务地址', retryable=True)
            if attempt >= MAX_RETRIES:
                raise error from exc
        except TimeoutError as exc:
            error = MimoTtsError('mimo_timeout', '连接 MiMo 服务超时，请检查网络后重试', retryable=True)
            if attempt >= MAX_RETRIES:
                raise error from exc
        attempt += 1
        delay = RETRY_BACKOFF_SECONDS[min(attempt - 1, len(RETRY_BACKOFF_SECONDS) - 1)]
        logger.warning('MiMo TTS retry %s/%s after %ss (%s)', attempt, MAX_RETRIES, delay, error.code)
        time.sleep(delay)

    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(audio_bytes)
    duration = _audio_duration_seconds(output)
    if duration <= 0:
        try:
            output.unlink(missing_ok=True)
        except OSError:
            pass
        raise MimoTtsError('mimo_invalid_audio', 'MiMo 返回的 WAV 无法读取时长')
    usage = meta.get('usage') if isinstance(meta.get('usage'), dict) else None
    return {
        'audioPath': str(output),
        'filename': output.name,
        'duration': duration,
        'warnings': [],
        'provider': 'mimo',
        'model': meta.get('model') or MODEL,
        'requestId': meta.get('id'),
        'usage': usage,
    }
