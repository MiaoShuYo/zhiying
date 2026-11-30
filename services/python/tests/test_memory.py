import math
import os
import shutil
import struct
import tempfile
import time
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

from app import memory
from app.memory import MemorySampler, current_rss_mb, peak_rss_mb


def _write_tone(path: Path, seconds: float, rate: int = 24_000) -> None:
    frames = round(rate * seconds)
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes(b"".join(struct.pack("<h", int(2000 * math.sin(2 * math.pi * 440 * index / rate))) for index in range(frames)))


class MemoryTests(unittest.TestCase):
    def test_current_and_peak_rss_are_positive(self):
        rss = current_rss_mb()
        peak = peak_rss_mb()
        self.assertGreater(rss, 0.0)
        self.assertGreaterEqual(peak, rss)

    def test_sampler_records_baseline_peak_and_delta(self):
        with MemorySampler(0.05) as sampler:
            time.sleep(0.3)
        self.assertEqual(set(sampler.result), {"baselineMb", "peakMb", "deltaMb"})
        self.assertGreater(sampler.result["baselineMb"], 0.0)
        self.assertGreaterEqual(sampler.result["peakMb"], sampler.result["baselineMb"])
        self.assertAlmostEqual(
            sampler.result["deltaMb"],
            max(0.0, sampler.result["peakMb"] - sampler.result["baselineMb"]),
            places=1,
        )
        self.assertIsNone(sampler._thread, "sampler thread must be joined on exit")

    def test_sampler_stops_thread_when_body_raises(self):
        sampler = MemorySampler(0.05)
        with self.assertRaises(RuntimeError):
            with sampler:
                raise RuntimeError("generation failed")
        self.assertTrue(sampler._stop.is_set())
        self.assertIsNone(sampler._thread, "exception path must still stop the sampler thread")
        self.assertIn("peakMb", sampler.result)

    def test_unsupported_platform_reports_zero_instead_of_raising(self):
        with patch.object(memory, "_windows_memory", return_value=None), \
                patch.object(memory, "_proc_status_memory", return_value=None), \
                patch.object(memory, "_resource_peak_mb", return_value=None):
            self.assertEqual(0.0, memory.current_rss_mb())
            self.assertEqual(0.0, memory.peak_rss_mb())
            with MemorySampler(0.05) as sampler:
                time.sleep(0.1)
            self.assertEqual({"baselineMb": 0.0, "peakMb": 0.0, "deltaMb": 0.0}, sampler.result)


class AlignIdleTests(unittest.TestCase):
    def setUp(self):
        from app import main
        self.main = main
        self.saved_models = dict(main._ALIGN_MODELS)
        self.saved_used = dict(main._ALIGN_LAST_USED)
        self.saved_idle = os.environ.get("M2V_ALIGN_IDLE_SECONDS")
        main._ALIGN_MODELS.clear()
        main._ALIGN_LAST_USED.clear()

    def tearDown(self):
        main = self.main
        main._ALIGN_MODELS.clear()
        main._ALIGN_MODELS.update(self.saved_models)
        main._ALIGN_LAST_USED.clear()
        main._ALIGN_LAST_USED.update(self.saved_used)
        if self.saved_idle is None:
            os.environ.pop("M2V_ALIGN_IDLE_SECONDS", None)
        else:
            os.environ["M2V_ALIGN_IDLE_SECONDS"] = self.saved_idle

    def test_idle_seconds_environment_contract(self):
        cases = {None: 600, "": 600, "0": 0, "30": 60, "120": 120, "abc": 600, "-5": 600}
        for raw, expected in cases.items():
            if raw is None:
                os.environ.pop("M2V_ALIGN_IDLE_SECONDS", None)
            else:
                os.environ["M2V_ALIGN_IDLE_SECONDS"] = raw
            self.assertEqual(expected, self.main._align_idle_seconds(), f"raw={raw!r}")

    def test_unload_only_after_idle_threshold_and_zero_disables(self):
        from unittest.mock import patch as mock_patch
        main = self.main
        os.environ["M2V_ALIGN_IDLE_SECONDS"] = "60"
        main._ALIGN_MODELS["zh"] = (object(), object())
        main._ALIGN_LAST_USED["zh"] = 100.0
        with mock_patch.object(main, "_release_gpu_cache"):
            self.assertFalse(main._unload_idle_align_models(now=159.0))
            self.assertTrue(main._align_model_loaded())
            self.assertTrue(main._unload_idle_align_models(now=160.0))
            self.assertFalse(main._align_model_loaded())

        os.environ["M2V_ALIGN_IDLE_SECONDS"] = "0"
        main._ALIGN_MODELS["zh"] = (object(), object())
        main._ALIGN_LAST_USED["zh"] = 0.0
        with mock_patch.object(main, "_release_gpu_cache"):
            self.assertFalse(main._unload_idle_align_models(now=10_000.0))
            self.assertTrue(main._align_model_loaded())


class AudioConcatTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
    def test_ffmpeg_concat_preserves_rate_channels_and_pause(self):
        from app.main import _concat_segments_with_ffmpeg
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            paths = []
            for index in range(2):
                path = root / f"segment-{index}.wav"
                _write_tone(path, 0.2)
                paths.append(path)
            output = root / "out.wav"
            _concat_segments_with_ffmpeg(paths, output, 0.1)
            with wave.open(str(output), "rb") as handle:
                self.assertEqual(24_000, handle.getframerate())
                self.assertEqual(1, handle.getnchannels())
                frames = handle.getnframes()
            expected = round(0.2 * 24_000) * 2 + round(0.1 * 24_000)
            self.assertLessEqual(abs(frames - expected), 1, "concat must keep both segments and the sentence pause")

    def test_empty_segment_keeps_legacy_error_text(self):
        from app.main import _segment_audio_format
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "empty.wav"
            with wave.open(str(path), "wb") as handle:
                handle.setnchannels(1)
                handle.setsampwidth(2)
                handle.setframerate(16_000)
                handle.writeframes(b"")
            with self.assertRaises(RuntimeError) as context:
                _segment_audio_format(path, 2)
            self.assertIn("第 3 段旁白没有可用语音", str(context.exception))


if __name__ == "__main__":
    unittest.main()
