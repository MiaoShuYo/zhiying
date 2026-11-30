"""F0 相对音高形状的声调检测（#336 / V1.9.2）。

用途：在 ``/align`` 之后对「高风险读音」的字符片段做一次轻量声学复核。分类只看
同一音节内部的相对音高形状（阴平=平、阳平=升、上声=降升、去声=降），不依赖绝对音高，
因此对不同说话人/音色保持稳定。

明确局限（§2.4.6，必须如实报告，不得虚报）：
- 本机没有带声调的声学/音素识别模型，只有 CTC 字符级强制对齐 + F0 轮廓；
  F0 启发式无法保证区分所有声母、韵母、声调；
- 过短片段、清音/静音、噪声、轮廓抖动过大、置信度低于阈值一律返回 ``unknown``；
- ``ok`` 只表示「F0 形状与目标声调一致」，不代表整字发音正确；
- 真实发音正确率提升只能用预标注样本 + 人工抽样量化。
"""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

DEFAULT_MIN_CONFIDENCE = 0.65
DEFAULT_MIN_DURATION_SECONDS = 0.12
DEFAULT_SAMPLE_RATE = 16_000

# torchaudio.detect_pitch_frequency 的默认帧长（10 ms）。
_FRAME_SECONDS = 0.01
_PITCH_LOW_HZ = 70.0
_PITCH_HIGH_HZ = 1000.0
_MIN_VOICED_FRAMES = 6
# 相邻帧（10 ms）音高差的中位数上限；噪声/清音伪基频会远超该值。
_MAX_PITCH_JITTER = 1.0


def expected_tone(reading: object) -> int | None:
    """从 tone3 读音（如 ``hang2`` / ``de5``）取声调；非法返回 None。"""
    if not isinstance(reading, str):
        return None
    normalized = reading.strip().lower()
    if len(normalized) < 2 or not normalized[-2].isalpha() or normalized[-1] not in '12345':
        return None
    return int(normalized[-1])


def _load_waveform(audio: Any, sample_rate: int | None) -> tuple[Any, int]:
    import torch

    if isinstance(audio, torch.Tensor):
        waveform = audio.detach().float().cpu()
        if waveform.dim() > 1:
            waveform = waveform.reshape(-1, waveform.shape[-1]).mean(dim=0)
        return waveform, int(sample_rate or DEFAULT_SAMPLE_RATE)
    if isinstance(audio, (str, Path)):
        import torchaudio

        waveform, rate = torchaudio.load(str(audio))
        waveform = waveform.detach().float()
        if waveform.dim() > 1:
            waveform = waveform.mean(dim=0)
        return waveform.cpu(), int(rate)
    raise TypeError('audio 必须是音频文件路径或 torch.Tensor 单声道波形')


def _analyse_clip(clip: Any, sample_rate: int) -> tuple[int | None, float]:
    """返回 (观察到的声调 1–4 或 None, 置信度 0–1)。"""
    import torch
    import torchaudio

    frames = math.ceil(clip.shape[-1] / max(1.0, sample_rate * _FRAME_SECONDS))
    if frames < 4:
        return None, 0.0
    window = 15 if frames >= 35 else max(3, frames // 2)
    f0 = torchaudio.functional.detect_pitch_frequency(
        clip.unsqueeze(0), sample_rate, win_length=window,
    )[0]

    voiced = (f0 >= _PITCH_LOW_HZ) & (f0 <= _PITCH_HIGH_HZ)
    voiced_count = int(voiced.sum())
    coverage = voiced_count / max(1, f0.shape[-1])
    if voiced_count < _MIN_VOICED_FRAMES:
        return None, 0.0

    semitones = 12.0 * torch.log2(f0[voiced].clamp(min=1e-3))
    if voiced_count > 2:
        jitter = float(torch.quantile((semitones[1:] - semitones[:-1]).abs(), 0.9))
        if jitter > _MAX_PITCH_JITTER:
            return None, 0.0

    x = torch.linspace(0.0, 1.0, voiced_count)
    centered_x = x - x.mean()
    centered_y = semitones - semitones.mean()
    variance = float((centered_y ** 2).sum())
    if variance <= 1e-6:
        # 完全平直：只有阴平能给出较高置信度，其余交给调用方阈值判断。
        return 1, min(1.0, coverage / 0.8)

    slope = float((centered_x * centered_y).sum() / (centered_x ** 2).sum())
    linear_residual = centered_y - slope * centered_x
    r2_linear = max(0.0, 1.0 - float((linear_residual ** 2).sum()) / variance)

    design = torch.stack([torch.ones_like(x), x, x * x], dim=1)
    coefficients = torch.linalg.lstsq(design, semitones.unsqueeze(1)).solution.squeeze(1)
    curvature = float(coefficients[2])
    quadratic_residual = semitones - design @ coefficients
    r2_quadratic = max(0.0, 1.0 - float((quadratic_residual ** 2).sum()) / variance)

    edge = max(1, voiced_count // 4)
    delta = float(semitones[-edge:].median() - semitones[:edge].median())
    ordered = torch.sort(semitones).values
    pitch_range = float(ordered[int(0.9 * (voiced_count - 1))] - ordered[int(0.1 * (voiced_count - 1))])

    if curvature > 1.2 and curvature > 1.5 * abs(pitch_range) and abs(delta) < 2.0 and r2_quadratic >= 0.55:
        tone = 3
        confidence = min(1.0, curvature / 8.0 + 0.2) * min(1.0, r2_quadratic / 0.8)
    elif delta > 1.2 and r2_linear >= 0.5:
        tone = 2
        confidence = min(1.0, abs(delta) / 2.0) * (0.6 + 0.4 * r2_linear)
    elif delta < -1.2 and r2_linear >= 0.5:
        tone = 4
        confidence = min(1.0, abs(delta) / 2.0) * (0.6 + 0.4 * r2_linear)
    elif abs(delta) <= 1.2 and pitch_range <= 2.0:
        tone = 1
        confidence = 1.0 / (1.0 + pitch_range / 2.0 + abs(delta) / 1.5)
    else:
        return None, 0.0

    confidence = min(1.0, max(0.0, confidence * min(1.0, coverage / 0.8)))
    return tone, confidence


def verify_spans(
    audio: Any,
    spans: list[Any],
    readings: list[str],
    *,
    sample_rate: int | None = None,
    min_confidence: float = DEFAULT_MIN_CONFIDENCE,
    min_duration_seconds: float = DEFAULT_MIN_DURATION_SECONDS,
) -> list[dict]:
    """逐字符片段检测声调。

    - ``audio``：音频文件路径，或单声道波形 ``torch.Tensor``（此时需给 ``sample_rate``）；
    - ``spans``：``{start, end, text}`` 列表（/align 的 wordTimings 结构），也接受
      ``(start, end)`` 二元组；
    - ``readings``：与 spans 对齐的目标读音；``None``/空串表示该片段不检测（跳过）。

    返回每项含 ``index / char / expectedTone / observedTone / confidence / verdict``，
    ``verdict`` ∈ ``ok | mismatch | unknown``；不确定一律 ``unknown``。
    """
    if not isinstance(readings, (list, tuple)):
        raise TypeError('readings 必须是列表')
    waveform, rate = _load_waveform(audio, sample_rate)
    total_samples = int(waveform.shape[-1])

    checks: list[dict] = []
    for index, span in enumerate(spans):
        reading = readings[index] if index < len(readings) else None
        if not isinstance(reading, str) or not reading.strip():
            continue
        expected = expected_tone(reading)

        char = ''
        start = end = 0.0
        if isinstance(span, dict):
            char = str(span.get('text') or '')[:1]
            start = float(span.get('start') or 0.0)
            end = float(span.get('end') or 0.0)
        elif isinstance(span, (list, tuple)) and len(span) >= 2:
            start, end = float(span[0]), float(span[1])

        observed: int | None = None
        confidence = 0.0
        duration = end - start
        first = max(0, int(round(start * rate)))
        last = min(total_samples, int(round(end * rate)))
        if duration >= min_duration_seconds and last - first >= min_duration_seconds * rate:
            observed, confidence = _analyse_clip(waveform[first:last], rate)

        if expected in (1, 2, 3, 4) and observed is not None and confidence >= min_confidence:
            verdict = 'ok' if observed == expected else 'mismatch'
        else:
            verdict = 'unknown'

        checks.append({
            'index': index,
            'char': char,
            'expectedTone': expected,
            'observedTone': observed,
            'confidence': round(float(confidence), 3),
            'verdict': verdict,
        })
    return checks
