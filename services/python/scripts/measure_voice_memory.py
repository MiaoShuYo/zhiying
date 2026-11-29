#!/usr/bin/env python
"""#334 语音生成内存基线/优化后测量脚本。

固定音色、文本与场景数，在**当前工作区代码**上运行 F5 合成，输出
`data/tmp/v192-memory/<timestamp>-<label>.json` / `.md`，包含：
每场景耗时、peakMb、rssBeforeMb、rssAfterMb、5 场景 RSS 序列、音频时长/字节。

本机 F5 推理约 45–50 秒/段，因此脚本把总段数控制在 ~10 段：
单场景（首次调用，含模型加载）+ 连续 5 场景 + 长文本（3 段）。

用法（在 services/python 下或任意目录）：
    .venv\\Scripts\\python.exe scripts/measure_voice_memory.py --label baseline
    .venv\\Scripts\\python.exe scripts/measure_voice_memory.py --label optimized
"""
from __future__ import annotations

import argparse
import gc
import json
import os
import sys
import time
import wave
from datetime import datetime
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = SERVICE_ROOT.parents[1]
DEFAULT_OUT_DIR = REPO_ROOT / "data" / "tmp" / "v192-memory"
FIVE_SCENES = 5

# 单场景：两句话（约 55 字），首次调用包含 F5 模型加载。
SCENE_TEXT = "本视频说明本地语音合成的内存优化。重点记录单场景的峰值内存和生成耗时，作为后续对比的基线。"
# 连续 5 场景：每句一段，观察任务结束后 RSS 是否持续增长。
FIVE_TEXTS = [
    "第一段旁白说明内存峰值的主要来源。",
    "第二段旁白说明逐段写出临时音频的作用。",
    "第三段旁白说明合成结束后的对象释放。",
    "第四段旁白说明显卡缓存的清理时机。",
    "第五段旁白说明长时间运行时的稳定性。",
]
# 长文本：三句话，检查音频完整性与长输入下的峰值。
LONG_TEXT = (
    "长篇旁白需要跨越多个句子，用来观察中间音频缓冲是否持续累积。"
    "逐段生成后立即写入临时文件，不要把所有音频对象同时留在内存里。"
    "合成结束无论成功还是失败都要清理中间对象并释放缓存。"
)


def _parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Measure F5-TTS synthesis memory (V1.9.2 #334)")
    parser.add_argument("--label", default="run", help="写入文件名的标签，例如 baseline / optimized")
    parser.add_argument("--voice", default=None, help="音色目录名，默认 global-default 或第一个可用音色")
    parser.add_argument("--out-dir", default=str(DEFAULT_OUT_DIR))
    parser.add_argument("--speed", type=float, default=1.0)
    parser.add_argument("--sentence-pause", type=float, default=0.12)
    return parser.parse_args(argv)


def _prepare_environment() -> None:
    # 与开发/安装模式一致：固定数据与模型根目录，避免 cwd 影响 app.main 的默认值。
    os.environ.setdefault("M2V_DATA_DIR", str(REPO_ROOT / "data"))
    os.environ.setdefault("M2V_MODELS_ROOT", str(REPO_ROOT / "data" / "models"))
    if str(SERVICE_ROOT) not in sys.path:
        sys.path.insert(0, str(SERVICE_ROOT))


def _pick_voice(voices_root: Path, requested: str | None) -> Path:
    if requested:
        candidate = voices_root / requested
        if not candidate.is_dir():
            raise SystemExit(f"音色目录不存在：{candidate}")
        return candidate
    preferred = voices_root / "global-default"
    if preferred.is_dir() and list(preferred.glob("reference.*")):
        return preferred
    for candidate in sorted(voices_root.iterdir()):
        if candidate.is_dir() and list(candidate.glob("reference.*")):
            return candidate
    raise SystemExit(f"没有可用音色（需要 {voices_root}/<voice>/reference.*）")


def _wav_info(path: Path) -> dict:
    with wave.open(str(path), "rb") as handle:
        frames = handle.getnframes()
        rate = handle.getframerate() or 1
        return {
            "audioSeconds": round(frames / rate, 3),
            "bytes": path.stat().st_size,
            "channels": handle.getnchannels(),
            "sampleRate": rate,
            "sampleWidth": handle.getsampwidth(),
        }


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    _prepare_environment()
    out_dir = Path(args.out_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    from app.main import F5TTS_MODEL_DIR, F5TTSProvider
    from app.memory import MemorySampler, current_rss_mb, peak_rss_mb

    voice_root = _pick_voice((REPO_ROOT / "data" / "voices"), args.voice)
    references = sorted(voice_root.glob("reference.*"))
    transcript = (voice_root / "transcript.txt").read_text(encoding="utf-8")

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    base_name = f"{stamp}-{args.label}" if args.label else stamp
    audio_dir = out_dir / base_name
    audio_dir.mkdir(parents=True, exist_ok=True)
    json_path = out_dir / f"{base_name}.json"
    md_path = out_dir / f"{base_name}.md"

    try:
        import torch
        device = "xpu" if hasattr(torch, "xpu") and torch.xpu.is_available() else "cpu"
    except Exception:
        device = "unknown"

    provider = F5TTSProvider()
    counter = {"value": 0}

    def synthesize(text: str, label: str) -> dict:
        counter["value"] += 1
        output = audio_dir / f"{counter['value']:02d}-{label}.wav"
        gc.collect()
        rss_before = current_rss_mb()
        sampler = MemorySampler()
        started = time.perf_counter()
        with sampler:
            warnings = provider.synthesize(
                ref_file=references[0],
                ref_text=transcript,
                text=text,
                output=output,
                speed=args.speed,
                sentence_pause=args.sentence_pause,
            )
        wall = time.perf_counter() - started
        gc.collect()
        rss_after = current_rss_mb()
        info = _wav_info(output)
        return {
            "textChars": len(text),
            "wallSeconds": round(wall, 3),
            "rssBeforeMb": rss_before,
            "rssAfterMb": rss_after,
            **sampler.result,
            "processPeakMb": peak_rss_mb(),
            "warnings": warnings,
            "audioFile": str(output),
            **info,
        }

    started_at = time.perf_counter()
    # 单场景：进程内首次合成，含 F5 模型加载；与优化后同口径对比。
    single = synthesize(SCENE_TEXT, "single")
    # 连续 5 场景：记录每场景结束后的 RSS，计算斜率。
    five = [synthesize(text, f"five-{index + 1}") for index, text in enumerate(FIVE_TEXTS)]
    rss_sequence = [run["rssAfterMb"] for run in five]
    slope = (rss_sequence[-1] - rss_sequence[0]) / (len(rss_sequence) - 1) if len(rss_sequence) > 1 else 0.0
    # 长文本：音频完整性（时长/字节）与 OOM 风险。
    long_run = synthesize(LONG_TEXT, "long_text")
    total_seconds = round(time.perf_counter() - started_at, 3)

    payload = {
        "label": args.label,
        "timestamp": datetime.now().isoformat(timespec="seconds"),
        "repoRoot": str(REPO_ROOT),
        "voice": voice_root.name,
        "voiceDir": str(voice_root),
        "reference": str(references[0]),
        "device": device,
        "modelDir": str(F5TTS_MODEL_DIR),
        "python": sys.version.split()[0],
        "speed": args.speed,
        "sentencePause": args.sentence_pause,
        "fiveScenes": FIVE_SCENES,
        "sceneTextChars": len(SCENE_TEXT),
        "longTextChars": len(LONG_TEXT),
        "totalSeconds": total_seconds,
        "processPeakMb": peak_rss_mb(),
        "scenarios": {
            "single": single,
            "five_scenes": {
                "scenes": five,
                "rssAfterMb": rss_sequence,
                "peakMb": max(run["peakMb"] for run in five),
                "slopeMbPerScene": round(slope, 1),
            },
            "long_text": long_run,
        },
    }
    json_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    md_path.write_text(_markdown(payload), encoding="utf-8")

    print(f"label={args.label} device={device} voice={voice_root.name} total_s={total_seconds}")
    print(f"single: peak={single['peakMb']}MB delta={single['deltaMb']}MB wall={single['wallSeconds']}s")
    print(f"five: rss={rss_sequence} slope={payload['scenarios']['five_scenes']['slopeMbPerScene']}MB/scene")
    print(f"long: audio_s={long_run['audioSeconds']} bytes={long_run['bytes']} peak={long_run['peakMb']}MB")
    print(f"json={json_path}")
    print(f"md={md_path}")
    return 0


def _row(name: str, run: dict) -> str:
    return (
        f"| {name} | {run['textChars']} | {run['audioSeconds']} | {run['wallSeconds']} | "
        f"{run['rssBeforeMb']} | {run['peakMb']} | {run['deltaMb']} | {run['rssAfterMb']} | {run['processPeakMb']} |"
    )


def _markdown(payload: dict) -> str:
    scenarios = payload["scenarios"]
    single = scenarios["single"]
    five = scenarios["five_scenes"]
    long_run = scenarios["long_text"]
    lines = [
        f"# Voice memory measurement · {payload['label']}",
        "",
        f"- timestamp: {payload['timestamp']}",
        f"- voice: {payload['voice']} ({payload['voiceDir']})",
        f"- device: {payload['device']}",
        f"- modelDir: {payload['modelDir']}",
        f"- python: {payload['python']}",
        f"- speed={payload['speed']} sentencePause={payload['sentencePause']}",
        f"- totalSeconds: {payload['totalSeconds']}",
        "- 单场景为进程内首次合成，包含 F5 模型加载；两次测量同口径。",
        "",
        "## 单场景与长文本",
        "",
        "| 场景 | 文本字数 | 音频秒 | 耗时(s) | 基线RSS(MB) | 峰值(MB) | Delta(MB) | 结束RSS(MB) | 进程峰值(MB) |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        _row("single", single),
        _row("long_text", long_run),
        "",
        "## 连续 5 场景",
        "",
        "| 场景 | 文本字数 | 音频秒 | 耗时(s) | 基线RSS(MB) | 峰值(MB) | Delta(MB) | 结束RSS(MB) | 进程峰值(MB) |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for index, run in enumerate(five["scenes"], start=1):
        lines.append(_row(f"five-{index}", run))
    lines.extend([
        "",
        f"- 结束 RSS 序列: `{five['rssAfterMb']}` MB",
        f"- 斜率: **{five['slopeMbPerScene']} MB/场景**（阈值 ≤50）",
        f"- 峰值: **{five['peakMb']} MB**",
        "",
    ])
    return "\n".join(lines)


if __name__ == "__main__":
    raise SystemExit(main())
