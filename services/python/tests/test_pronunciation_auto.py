"""#336 单元测试：合成端 token 校验、多音字语境、同音替字、F0 声调检测。

覆盖 doc/V1.9.2_issues.md §4.3 的 #336-1 / #336-2 / #336-3 / #336-6。
运行：cd services/python; .venv\\Scripts\\python.exe -m unittest discover -s tests -p "test_pronunciation_auto.py" -v
"""

import math
import sys
import types
import unittest
from unittest.mock import patch

from app.pronunciation import (
    PRONUNCIATION_STRATEGY_VERSION,
    candidates,
    f5_pronunciation,
    resolve,
    strategy_version,
)
from app.pronunciation_fallback import (
    FALLBACK_TABLE,
    Replacement,
    apply_fallbacks,
    plan_fallbacks,
    restore_replacements,
)
from app.tone_verify import expected_tone, verify_spans

try:
    import torch
except ImportError:  # pragma: no cover - 未安装 tts extra 时跳过声学测试
    torch = None
try:
    import torchaudio  # noqa: F401  (app.tone_verify 内部惰性导入)
except ImportError:  # pragma: no cover
    torchaudio = None

TTS_AVAILABLE = torch is not None and torchaudio is not None


class _FakeF5:
    """最小 f5_tts.infer.utils_infer 替身，隔离真实模型与推理线程。"""

    def __init__(self):
        self.module = types.ModuleType('f5_tts.infer.utils_infer')

        def converter(texts, *args, **kwargs):
            return [list(text) for text in texts]

        def batch(ref_audio, ref_text, gen_text_batches, *args, **kwargs):
            return [self.module.convert_char_to_pinyin([ref_text + chunk])[0] for chunk in gen_text_batches]

        self.original_converter, self.batch = converter, batch
        self.module.convert_char_to_pinyin = converter
        self.module.infer_batch_process = batch
        self.packages = {
            'f5_tts': types.ModuleType('f5_tts'),
            'f5_tts.infer': types.ModuleType('f5_tts.infer'),
            'f5_tts.infer.utils_infer': self.module,
        }
        self.packages['f5_tts'].infer = self.packages['f5_tts.infer']
        self.packages['f5_tts.infer'].utils_infer = self.module


class F5TokenValidationTests(unittest.TestCase):
    # #336-1
    def test_strategy_version_is_bumped_for_cache_invalidation(self):
        self.assertEqual(PRONUNCIATION_STRATEGY_VERSION, 3)
        self.assertEqual(strategy_version(), 3)

    def test_target_pinyin_reaches_f5_converter_and_context_restores(self):
        fake = _FakeF5()
        with patch.dict(sys.modules, fake.packages):
            with f5_pronunciation('银行', ['yin2', 'hang2']):
                values = fake.module.infer_batch_process(None, '参考', ['银行'])
                self.assertIn('hang2', values[0])
                self.assertIn('yin2', values[0])
            self.assertIs(fake.module.convert_char_to_pinyin, fake.original_converter)
            self.assertIs(fake.module.infer_batch_process, fake.batch)

            with self.assertRaises(RuntimeError):
                with f5_pronunciation('行', ['hang2']):
                    raise RuntimeError('inference failed')
            self.assertIs(fake.module.convert_char_to_pinyin, fake.original_converter)
            self.assertIs(fake.module.infer_batch_process, fake.batch)

    def test_unmapped_reading_raises_instead_of_silently_succeeding(self):
        fake = _FakeF5()
        with patch.dict(sys.modules, fake.packages):
            with f5_pronunciation('银行', ['yin2']):
                with self.assertRaises(ValueError) as ctx:
                    fake.module.infer_batch_process(None, '参考', ['银行'])
        self.assertIn('F5-TTS 词表不支持', str(ctx.exception))
        self.assertIn('「行」', str(ctx.exception))

    def test_structurally_invalid_token_raises(self):
        fake = _FakeF5()
        with patch.dict(sys.modules, fake.packages):
            with f5_pronunciation('行', ['hang9']):
                with self.assertRaises(ValueError) as ctx:
                    fake.module.infer_batch_process(None, '参考', ['行'])
        self.assertIn('「行」', str(ctx.exception))

    def test_unknown_but_well_formed_token_raises_when_vocab_is_available(self):
        from app.pronunciation import _f5_pinyin_vocab

        vocabulary = _f5_pinyin_vocab()
        if vocabulary is None:
            self.skipTest('本机没有 F5 词表，无法验证词表成员校验')
        self.assertNotIn('zzz2', vocabulary)
        fake = _FakeF5()
        with patch.dict(sys.modules, fake.packages):
            with f5_pronunciation('行', ['zzz2']):
                with self.assertRaises(ValueError):
                    fake.module.infer_batch_process(None, '参考', ['行'])

    def test_valid_alternative_reading_is_not_over_validated(self):
        # 行 读 xing2 是合法多音字读音，token 层不应报错（语义由 resolve 负责）。
        fake = _FakeF5()
        with patch.dict(sys.modules, fake.packages):
            with f5_pronunciation('行', ['xing2']):
                values = fake.module.infer_batch_process(None, '参考', ['行'])
        self.assertIn('xing2', values[0])

    def test_neutral_syllable_missing_from_vocab_warns_but_does_not_abort(self):
        # 「个」轻声 ge5 → F5 token 为 ge；若词表缺 ge，F5 自身也只会落到 unknown，
        # 这里保持与 F5 默认路径一致，但必须留下非静默 warning。
        from app.pronunciation import _f5_pinyin_vocab

        vocabulary = _f5_pinyin_vocab()
        warnings: list[str] = []
        fake = _FakeF5()
        with patch.dict(sys.modules, fake.packages):
            with f5_pronunciation('个', ['ge5'], warnings=warnings):
                values = fake.module.infer_batch_process(None, '参考', ['个'])
        self.assertIn('ge', values[0])
        if vocabulary is None or 'ge' in vocabulary:
            self.assertEqual(warnings, [])
        else:
            self.assertTrue(warnings)
            self.assertIn('轻声', warnings[0])


class HeteronymContextTests(unittest.TestCase):
    # #336-2：现有 resolve 的多音字语境判断不被破坏（补断言）。
    def test_shu_yi_shu_uses_shu3_for_both_counts(self):
        # #336 盲听 S11：数一数 = shǔ yi shǔ；数字仍为 shu4。
        readings, _ = resolve('请数一数有多少个数字。', [], 'https://example.invalid', 'remote')
        self.assertEqual((readings[1], readings[2], readings[3]), ('shu3', 'yi1', 'shu3'))
        self.assertEqual(readings[8], 'shu4')

        repeated, _ = resolve('数一数，再数一数。', [], 'https://example.invalid', 'remote')
        self.assertEqual([repeated[index] for index in (0, 2, 5, 7)], ['shu3', 'shu3', 'shu3', 'shu3'])

    def test_cheng_in_weighing_context_uses_cheng1(self):
        # #336 盲听 S09：本地模型在「重新称了」里误选 cheng4；确定语境必须固定 cheng1。
        readings, _ = resolve('他重新称了箱子的重量。', [], 'https://example.invalid', 'remote')
        self.assertEqual(readings[3], 'cheng1')
        self.assertEqual(resolve('请称重箱子。', [], 'https://example.invalid', 'remote')[0][1], 'cheng1')
        weighed, _ = resolve('先称一称。', [], 'https://example.invalid', 'remote')
        self.assertEqual((weighed[1], weighed[3]), ('cheng1', 'cheng1'))

        # 对称 / 称心 仍是 chen4，不能被动词语境规则覆盖。
        self.assertEqual(resolve('这个图案对称。', [], 'https://example.invalid', 'remote')[0][5], 'chen4')
        self.assertEqual(resolve('称心如意。', [], 'https://example.invalid', 'remote')[0][0], 'chen4')

    def test_same_char_uses_context_specific_reading(self):
        cases = {
            '银行': ['yin2', 'hang2'],
            '行走': ['xing2', 'zou3'],
            '重量': ['zhong4', 'liang4'],
            '重新': ['chong2', 'xin1'],
            '音乐': ['yin1', 'yue4'],
            '快乐': ['kuai4', 'le4'],
            '长度': ['chang2', 'du4'],
            '长大': ['zhang3', 'da4'],
        }
        for text, expected in cases.items():
            readings, warnings = resolve(text, [], 'https://example.invalid', 'remote')
            self.assertEqual(readings, expected, text)
            self.assertEqual(warnings, [], text)


class FallbackTableTests(unittest.TestCase):
    # #336-3
    def test_table_covers_required_high_risk_readings(self):
        required = {
            ('行', 'hang2'): '航',
            ('重', 'chong2'): '崇',
            ('长', 'zhang3'): '掌',
            ('乐', 'yue4'): '岳',
            ('还', 'huan2'): '环',
            ('数', 'shu4'): '术',
        }
        for key, replacement in required.items():
            self.assertEqual(FALLBACK_TABLE.get(key), replacement, key)
        for (char, reading), replacement in FALLBACK_TABLE.items():
            self.assertEqual(len(replacement), 1, (char, reading))
            self.assertNotEqual(replacement, char)
            self.assertIn(reading, candidates(replacement), (char, reading))

    def test_apply_restore_changes_only_synthesis_text(self):
        original = '银行资金'
        readings = ['yin2', 'hang2', 'zi1', 'jin1']
        synthesis, replacements = apply_fallbacks(original, readings)
        self.assertEqual(synthesis, '银航资金')
        self.assertEqual(original, '银行资金', '原文不得被修改')
        self.assertEqual(replacements, [Replacement(index=1, original='行', replacement='航', reading='hang2')])
        self.assertEqual(restore_replacements(synthesis, replacements), original)

    def test_non_table_and_wrong_context_are_untouched(self):
        text = '行走重要'
        readings = ['xing2', 'zou3', 'zhong4', 'yao4']
        self.assertEqual(plan_fallbacks(text, readings), [])
        synthesis, replacements = apply_fallbacks(text, readings)
        self.assertEqual((synthesis, replacements), (text, []))

    def test_repeated_chars_restore_by_position(self):
        text = '行行'
        synthesis, replacements = apply_fallbacks(text, ['hang2', 'hang2'])
        self.assertEqual(synthesis, '航航')
        self.assertEqual([item.index for item in replacements], [0, 1])
        self.assertEqual(restore_replacements(synthesis, replacements), text)

    def test_readings_length_mismatch_is_skipped_not_fatal(self):
        text = '银行'
        self.assertEqual(apply_fallbacks(text, ['yin2']), (text, []))
        self.assertEqual(plan_fallbacks(text, []), [])

    def test_restore_skips_unexpected_position_instead_of_corrupting(self):
        replacements = [Replacement(index=0, original='行', replacement='航', reading='hang2')]
        self.assertEqual(restore_replacements('银行', replacements), '银行')

    def test_empty_inputs_are_safe(self):
        self.assertEqual(plan_fallbacks('', []), [])
        self.assertEqual(apply_fallbacks('', []), ('', []))
        self.assertEqual(restore_replacements('银行', []), '银行')


# --- #336-6：F0 声调检测 -------------------------------------------------------

def _tone1(x: float) -> float:
    return 0.0  # 阴平：平


def _tone2(x: float) -> float:
    return -2.0 + 4.0 * x  # 阳平：升


def _tone3(x: float) -> float:
    return -2.0 * math.sin(math.pi * x)  # 上声：降升


def _tone4(x: float) -> float:
    return 2.0 - 4.0 * x  # 去声：降


def _tone_wave(contour, duration: float = 0.4, f0: float = 180.0, sample_rate: int = 16_000):
    """带谐波的合成元音，音高按 contour(归一化时间) 变化（半音）。"""
    frames = int(sample_rate * duration)
    times = torch.arange(frames, dtype=torch.float32) / sample_rate
    semitones = torch.tensor([contour(float(value) / duration) for value in times], dtype=torch.float32)
    frequency = f0 * torch.pow(2.0, semitones / 12.0)
    phase = 2 * math.pi * torch.cumsum(frequency, dim=0) / sample_rate
    harmonics = (1.0, 0.25, 0.1)
    wave = sum(weight * torch.sin(order * phase) for order, weight in enumerate(harmonics, start=1)) / sum(harmonics)
    return wave


def _silence(duration: float, sample_rate: int = 16_000):
    return torch.zeros(int(sample_rate * duration), dtype=torch.float32)


def _sentence(contours, syllable: float = 0.4, gap: float = 0.06):
    chars = '妈麻马骂'
    chunks, spans, cursor = [], [], 0.0
    for index, contour in enumerate(contours):
        chunks.append(_tone_wave(contour, duration=syllable))
        spans.append({'text': chars[index], 'start': cursor, 'end': cursor + syllable})
        cursor += syllable
        if index < len(contours) - 1:
            chunks.append(_silence(gap))
            cursor += gap
    return torch.cat(chunks), spans


@unittest.skipUnless(TTS_AVAILABLE, '未安装 torch/torchaudio，跳过 F0 声调检测')
class ToneVerifyTests(unittest.TestCase):
    def test_correct_tone_shapes_are_ok_and_never_mismatch(self):
        audio, spans = _sentence([_tone1, _tone2, _tone3, _tone4])
        checks = verify_spans(audio, spans, ['ma1', 'ma2', 'ma3', 'ma4'])
        self.assertEqual([item['verdict'] for item in checks], ['ok', 'ok', 'ok', 'ok'], checks)
        self.assertEqual([item['observedTone'] for item in checks], [1, 2, 3, 4])
        self.assertEqual([item['char'] for item in checks], list('妈麻马骂'))
        self.assertTrue(all(0.0 <= item['confidence'] <= 1.0 for item in checks))

    def test_wrong_pitch_contour_is_never_reported_ok(self):
        # 目标阴平，实际音高轮廓是去声（音高形状模拟错误声调）。
        audio, spans = _sentence([_tone4], syllable=0.4)
        checks = verify_spans(audio, spans, ['ma1'])
        self.assertIn(checks[0]['verdict'], ('mismatch', 'unknown'))
        self.assertNotEqual(checks[0]['verdict'], 'ok')
        self.assertEqual(checks[0]['observedTone'], 4)

    def test_uniform_pitch_transposition_keeps_relative_tone(self):
        # 整体升高 5 个半音不改变相对音高形状，不应误报。
        audio, spans = _sentence([_tone2], syllable=0.4)
        shifted = _tone_wave(_tone2, duration=0.4, f0=180.0 * 2 ** (5 / 12))
        checks = verify_spans(shifted, spans, ['ma2'])
        self.assertEqual(checks[0]['verdict'], 'ok')

    def test_short_silent_and_noisy_spans_are_unknown(self):
        short = _tone_wave(_tone1, duration=0.05)
        checks = verify_spans(short, [{'text': '妈', 'start': 0.0, 'end': 0.05}], ['ma1'])
        self.assertEqual(checks[0]['verdict'], 'unknown')
        self.assertEqual(checks[0]['confidence'], 0.0)

        silent = _silence(0.4)
        checks = verify_spans(silent, [{'text': '麻', 'start': 0.0, 'end': 0.4}], ['ma2'])
        self.assertEqual(checks[0]['verdict'], 'unknown')

        torch.manual_seed(3)
        noise = torch.randn(8_000) * 0.2
        checks = verify_spans(noise, [{'text': '马', 'start': 0.0, 'end': 0.5}], ['ma3'])
        self.assertEqual(checks[0]['verdict'], 'unknown')

    def test_neutral_tone_and_missing_readings_are_unknown_or_skipped(self):
        audio, spans = _sentence([_tone1], syllable=0.4)
        checks = verify_spans(audio, spans, ['ma5'])
        self.assertEqual(checks[0]['expectedTone'], 5)
        self.assertEqual(checks[0]['verdict'], 'unknown')

        checks = verify_spans(audio, spans, [None])
        self.assertEqual(checks, [])

    def test_reading_indices_map_to_span_indices(self):
        audio, spans = _sentence([_tone1, _tone2, _tone3, _tone4])
        checks = verify_spans(audio, spans, ['ma1', None, '', 'ma4'])
        self.assertEqual([item['index'] for item in checks], [0, 3])
        self.assertEqual([item['verdict'] for item in checks], ['ok', 'ok'])


class SynthesisReadingsContractTests(unittest.TestCase):
    """#336-3/4：/synthesize 的 readings 与 synthesisText 等长，非中文位置为空串。"""

    def test_non_chinese_positions_become_empty_strings(self):
        from app.main import _readings_for_response

        text = '银行 a1，好'
        readings = ['yin2', 'hang2', ' ', 'a', '1', '，', 'hao3']
        self.assertEqual(
            _readings_for_response(text, readings),
            ['yin2', 'hang2', '', '', '', '', 'hao3'],
        )

    def test_length_mismatch_falls_back_to_raw_readings(self):
        from app.main import _readings_for_response

        self.assertEqual(_readings_for_response('银行', ['yin2']), ['yin2'])


class SynthesisArtifactCoordinateTests(unittest.TestCase):
    """#336-4/5：归一化合成文本 → 原文坐标；Web 依赖 synthesisText 与旁白等长。"""

    def test_multi_sentence_narration_keeps_source_length_and_restores(self):
        from app.main import _narration_segments, _source_coordinate_artifacts
        from app.pronunciation import resolve

        text = '# 标题\n银行在增长，行走中。'
        normalized = ' '.join(_narration_segments(text))
        self.assertNotEqual(len(normalized), len(text), '归一化会补句号/去 Markdown，长度本就不同')
        readings, _ = resolve(normalized, [], 'https://example.invalid', 'remote')
        hang = normalized.index('银行') + 1
        mapped = _source_coordinate_artifacts(text, normalized, readings, [Replacement(hang, '行', '航', 'hang2')])
        self.assertIsNotNone(mapped)
        synthesis_text, replacements, mapped_readings = mapped
        self.assertEqual(len(synthesis_text), len(text))
        self.assertEqual(len(mapped_readings), len(text))
        self.assertEqual(synthesis_text, text.replace('银行', '银航', 1))
        self.assertEqual(
            [(item.index, item.original, item.replacement) for item in replacements],
            [(text.index('银行') + 1, '行', '航')],
        )
        restored = list(synthesis_text)
        for item in replacements:
            restored[item.index] = item.original
        self.assertEqual(''.join(restored), text, '必须能等长还原原文，Web 才能写回字幕')

    def test_unmappable_texts_return_none_instead_of_guessing(self):
        from app.main import _source_coordinate_artifacts

        self.assertIsNone(_source_coordinate_artifacts('银行', '行走', [], []))
        self.assertIsNone(_source_coordinate_artifacts('银行', '银行', [], [Replacement(9, '行', '航', 'hang2')]))


class HighRiskReadingTests(unittest.TestCase):
    """#336：/synthesize 的 readings 只暴露需要声学复核的高风险目标。"""

    def test_only_polyphones_with_changed_reading_are_targets(self):
        from app.main import _high_risk_readings

        text = '银行行长在行走。'
        readings = ['yin2', 'hang2', 'hang2', 'zhang3', 'zai4', 'xing2', 'zou3', '。']
        risky = _high_risk_readings(text, readings, [])
        self.assertEqual([index for index, item in enumerate(risky) if item], [1, 2])
        self.assertEqual((risky[1], risky[2]), ('hang2', 'hang2'))

    def test_chang2_in_changdu_is_a_target_but_zhang3_is_default(self):
        from app.main import _high_risk_readings

        chang_du = ['chang2', 'du4']
        self.assertEqual(_high_risk_readings('长度', chang_du, []), ['chang2', ''])
        self.assertEqual(_high_risk_readings('长大', ['zhang3', 'da4'], []), ['', ''])

    def test_tone_sandhi_and_neutral_syllables_are_not_targets(self):
        from app.main import _high_risk_readings

        # 一/不的连读变调、结构助词轻声极其常见，不做 F0 复核以免淹没在 unknown 告警里。
        self.assertEqual(_high_risk_readings('一个', ['yi2', 'ge4'], []), ['', ''])
        self.assertEqual(_high_risk_readings('慢慢地', ['man4', 'man4', 'de5'], []), ['', '', ''])
        # 载 zai4 与默认 zai3 只是声调不同，也按低风险处理（记录在案）。
        self.assertEqual(_high_risk_readings('加载', ['jia1', 'zai4'], []), ['', ''])

    def test_replacements_are_always_targets(self):
        from app.main import _high_risk_readings

        text = '数量'
        readings = ['shu4', 'liang4']
        self.assertEqual(_high_risk_readings(text, readings, []), ['', ''])
        self.assertEqual(
            _high_risk_readings(text, readings, [Replacement(0, '数', '术', 'shu4')])[0],
            'shu4',
        )


class SyllableWindowTests(unittest.TestCase):
    """#336-6：CTC 字符 span 常只有 1~2 帧，F0 复核前必须扩成音节级窗口。"""

    def test_short_ctc_spans_are_expanded_by_neighbour_midpoints(self):
        from app.main import _syllable_windows

        words = [
            {'text': '银', 'start': 0.40, 'end': 0.42},
            {'text': '航', 'start': 0.60, 'end': 0.62},
            {'text': '航', 'start': 0.80, 'end': 0.82},
        ]
        windows = _syllable_windows(words)
        self.assertEqual([round(item['start'], 3) for item in windows], [0.31, 0.51, 0.71])
        self.assertEqual([round(item['end'], 3) for item in windows], [0.51, 0.71, 0.91])
        self.assertTrue(all(item['end'] - item['start'] >= 0.12 for item in windows))

    def test_long_spans_are_kept_unchanged(self):
        from app.main import _syllable_windows

        words = [{'text': '妈', 'start': 0.0, 'end': 0.4}]
        self.assertEqual(_syllable_windows(words), [{'text': '妈', 'start': 0.0, 'end': 0.4}])


class AlignmentToneMappingTests(unittest.TestCase):
    """#336-4 / #336-6：/align 声调检测的字符下标映射（不加载对齐模型）。"""

    def test_punctuation_and_spaces_do_not_shift_readings(self):
        from app.main import _alignment_tone_spans

        align_text = '银行，资金。'
        words = [
            {'text': char, 'start': index * 0.1, 'end': index * 0.1 + 0.1}
            for index, char in enumerate('银行资金')
        ]
        readings = ['yin2', 'hang2', '', 'zi1', 'jin1', '']
        spans, span_readings = _alignment_tone_spans(align_text, words, readings)
        self.assertEqual([span['srcIndex'] for span in spans], [0, 1, 3, 4])
        self.assertEqual(span_readings, ['yin2', 'hang2', 'zi1', 'jin1'])
        self.assertEqual([span['text'] for span in spans], list('银行资金'))

    def test_word_count_mismatch_is_not_detected(self):
        from app.main import _alignment_tone_spans

        words = [{'text': '银', 'start': 0.0, 'end': 0.1}, {'text': '行', 'start': 0.1, 'end': 0.2}]
        self.assertIsNone(_alignment_tone_spans('银行资金', words, ['yin2', 'hang2', 'zi1', 'jin1']))

    def test_tone_check_indexes_are_remapped_to_text_positions(self):
        from app.main import _remap_tone_check_indexes

        spans = [{'srcIndex': position} for position in (0, 1, 3, 4)]
        checks = [{'index': 0, 'verdict': 'ok'}, {'index': 2, 'verdict': 'mismatch'}]
        self.assertEqual(
            [item['index'] for item in _remap_tone_check_indexes(checks, spans)], [0, 3]
        )

    @unittest.skipUnless(TTS_AVAILABLE, '未安装 torch/torchaudio，跳过声调端到端映射')
    def test_verdicts_land_on_synthesis_text_positions(self):
        from app.main import _alignment_tone_spans, _remap_tone_check_indexes

        waveform, sentence_spans = _sentence([_tone1, _tone2])
        align_text = '妈，麻'
        words = [dict(item) for item in sentence_spans]
        readings = ['ma1', '', 'ma2']
        mapped = _alignment_tone_spans(align_text, words, readings)
        self.assertIsNotNone(mapped)
        spans, span_readings = mapped
        checks = verify_spans(waveform, spans, span_readings, sample_rate=16_000)
        checks = _remap_tone_check_indexes(checks, spans)
        self.assertEqual([item['index'] for item in checks], [0, 2])
        self.assertEqual([item['verdict'] for item in checks], ['ok', 'ok'])


class ExpectedToneTests(unittest.TestCase):
    def test_reading_tone_parsing(self):
        self.assertEqual(expected_tone('hang2'), 2)
        self.assertEqual(expected_tone('de5'), 5)
        self.assertIsNone(expected_tone(''))
        self.assertIsNone(expected_tone(None))
        self.assertIsNone(expected_tone('hang9'))
        self.assertIsNone(expected_tone('2'))


if __name__ == '__main__':
    unittest.main()
