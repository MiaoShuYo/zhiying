# -*- coding: utf-8 -*-
"""#469: 上下文数字规范化单测。

覆盖 issue 样本表全行、边界（0 / 连续零 / 分段 / 多场景批量一致性）、
原文↔合成文位置映射保持（字幕与词级对齐依赖）、readings 等长契约、
F5 词表回退，以及缓存指纹策略版本（web 预判 4/3 与本模块判据一致）。
"""
import re
import unittest

from app.number_normalization import (
    merge_aligned_words,
    normalize_numbers,
    normalize_with_readings,
    tone_targets_for_converted,
)

# issue #469「建议复现及回归样本」11 行（含纯英文反例）。
SAMPLES = [
    ("系统支持3种模式，最多处理100个任务。", "系统支持三种模式，最多处理一百个任务。"),
    ("一共有1234条记录。", "一共有一千二百三十四条记录。"),
    ("2026年12月2日发布。", "二零二六年十二月二日发布。"),
    ("当前时间是09:30。", "当前时间是九点三十分。"),
    ("温度为-3.5摄氏度。", "温度为负三点五摄氏度。"),
    ("成功率为99.9%。", "成功率为百分之九十九点九。"),
    ("价格为12.50元。", "价格为十二元五角。"),
    ("版本号为V1.9.3。", "版本号为V一点九点三。"),
    ("编号为007。", "编号为零零七。"),
    ("内存为16GB，端口为8080。", "内存为十六GB，端口为八零八零。"),
    ("There are 3 tasks.", "There are 3 tasks."),
]

# 边界：0、连续零、大数分组、时间前导零、分段（空格）边界等。
BOUNDS = [
    ("0", "零"),
    ("00", "零零"),
    ("我有0个", "我有零个"),
    ("第3课", "第三课"),
    ("10点", "十点"),
    ("10000001", "一千万零一"),
    ("10001", "一万零一"),
    ("100", "一百"),
    ("12.5元", "十二点五元"),
    ("20:05", "二十点零五分"),
    ("1.2.3.4", "一点二点三点四"),
    ("端口是8080", "端口是八零八零"),
    ("版本2.10.1发布", "版本二点十点一发布"),
    ("我有 100 个任务", "我有 一百 个任务"),
]


class IssueSampleTests(unittest.TestCase):
    """issue 样本表全行 + 不回归反例。"""

    def test_issue_samples(self):
        for source, expected in SAMPLES:
            with self.subTest(source=source):
                self.assertEqual(expected, normalize_numbers(source).text)

    def test_pure_english_not_forced_to_chinese(self):
        result = normalize_numbers("There are 3 tasks.")
        self.assertFalse(result.changed)
        self.assertEqual("There are 3 tasks.", result.text)

    def test_chinese_without_digits_unchanged(self):
        source = "纯中文句子，没有数字。"
        result = normalize_numbers(source)
        self.assertFalse(result.changed)
        self.assertEqual(source, result.text)

    def test_deterministic_decision(self):
        # 缓存指纹按「是否发生转换」预测 4/3，判定必须同输入同结果。
        for source, _ in SAMPLES + BOUNDS:
            with self.subTest(source=source):
                first = normalize_numbers(source)
                second = normalize_numbers(source)
                self.assertEqual(first.text, second.text)
                self.assertEqual(first.changed, second.changed)


class BoundaryTests(unittest.TestCase):
    def test_boundaries(self):
        for source, expected in BOUNDS:
            with self.subTest(source=source):
                self.assertEqual(expected, normalize_numbers(source).text)

    def test_batch_consistency(self):
        # 多场景批量：逐条独立转换、顺序无关（批量生成各场景互不影响）。
        texts = [source for source, _ in SAMPLES + BOUNDS]
        forward = [normalize_numbers(text).text for text in texts]
        backward = [normalize_numbers(text).text for text in reversed(texts)][::-1]
        self.assertEqual(forward, backward)


class ReadingContractTests(unittest.TestCase):
    """readings 与转换后文本必须等长（f5_pronunciation 的硬约束）。"""

    def test_readings_length_equals_converted_text(self):
        source = "系统支持3种模式，最多处理100个任务。"
        converted, conv_readings, changed = normalize_with_readings(source, list(source))
        self.assertTrue(changed)
        self.assertEqual(len(converted), len(conv_readings))

    def test_unconverted_chars_keep_original_readings(self):
        source = "当前时间是09:30。"
        readings = [f"R{index}" for index in range(len(source))]
        converted, conv_readings, changed = normalize_with_readings(source, readings)
        self.assertTrue(changed)
        # 未转换字符沿用原 readings（多音字纠音不丢）。
        self.assertEqual("R0", conv_readings[0])
        # 转换块新汉字得到拼音读音（tone3 格式），不是原位残留。
        self.assertRegex(conv_readings[5], r"^[a-z]+[1-4]?$")

    def test_missing_readings_padding_keeps_length(self):
        source = "系统支持3种模式"
        converted, conv_readings, changed = normalize_with_readings(source, [])
        self.assertTrue(changed)
        self.assertEqual(len(converted), len(conv_readings))

    def test_unchanged_text_returns_readings_copy(self):
        source = "纯中文"
        readings = ["a", "b", "c"]
        converted, conv_readings, changed = normalize_with_readings(source, readings)
        self.assertFalse(changed)
        self.assertEqual(source, converted)
        self.assertEqual(readings, conv_readings)


class SourceMappingTests(unittest.TestCase):
    """原文↔合成文位置映射：字幕与词级对齐（web 单调 indexOf）依赖。"""

    def test_spans_are_identity_or_shared_block(self):
        source = "当前时间是09:30。"
        result = normalize_numbers(source)
        self.assertEqual(len(result.text), len(result.spans))
        for item in result.items:
            self.assertTrue(0 <= item.src_start < item.src_end <= len(source))
            slice_ = source[item.src_start:item.src_end]
            if slice_ == item.char:
                # 未转换字符：单位置恒等映射。
                self.assertEqual(item.src_start + 1, item.src_end)
            else:
                # 转换块：所有输出字符共享同一原文数字块 span。
                self.assertEqual("09:30", slice_)

    def test_spans_monotonic_for_indexof_mapping(self):
        for source, _ in SAMPLES + BOUNDS:
            result = normalize_numbers(source)
            previous = -1
            for start, end in result.spans:
                self.assertGreaterEqual(start, previous, source)
                previous = start
                self.assertLessEqual(end, len(source))

    def test_merged_words_locatable_in_source(self):
        # 模拟 /align 词级结果（转换文本逐字成词）合并回原文坐标。
        source = "当前时间是09:30"
        result = normalize_numbers(source)
        words = [{"text": char, "start": index * 0.1, "end": index * 0.1 + 0.1}
                 for index, char in enumerate(result.text)]
        merged = merge_aligned_words(words, result, source)
        cursor = 0
        for word in merged:
            index = source.find(word["text"], cursor)
            self.assertGreaterEqual(index, 0, f"无法在原文定位: {word['text']}")
            cursor = index + len(word["text"])
        blocks = [word for word in merged if word["text"] == "09:30"]
        self.assertEqual(1, len(blocks), "数字块应合并为一个词且 text 取原文子串")

    def test_tone_targets_remap_to_converted_coords(self):
        source = "当前时间是09:30。"
        targets = ["dang1", "qian2", "shi2", "jian1", "shi4", "", "", "", "", "", ""]
        self.assertEqual(len(source), len(targets))
        result = normalize_numbers(source)
        aligned = tone_targets_for_converted(targets, result)
        self.assertEqual(len(result.text), len(aligned))
        self.assertEqual("dang1", aligned[0])   # 未转换字符取原文目标
        self.assertEqual("", aligned[5])        # 数字块取原文数字位目标（不做声调复核）


class VocabFallbackTests(unittest.TestCase):
    """转换块读音不过 F5 词表即整块回退（合成/对齐两侧同一决策）。"""

    def test_empty_vocab_reverts_every_block(self):
        source = "系统支持3种模式"
        result = normalize_numbers(source, frozenset())
        self.assertEqual(source, result.text)
        self.assertFalse(result.changed)

    def test_real_f5_vocab_converts_samples(self):
        from app.pronunciation import _f5_pinyin_vocab

        vocab = _f5_pinyin_vocab()
        if vocab is None:
            self.skipTest("本地 F5 词表不可读")
        result = normalize_numbers("系统支持3种模式，最多处理100个任务。", vocab)
        self.assertTrue(result.changed, "实测词表下样本必须发生转换（#469 核心路径）")


class StrategyVersionTests(unittest.TestCase):
    """缓存指纹：基准版本不动；web 预判与本模块判据一致。"""

    def test_base_strategy_version_unchanged(self):
        from app.pronunciation import PRONUNCIATION_STRATEGY_VERSION, strategy_version

        self.assertEqual(3, PRONUNCIATION_STRATEGY_VERSION)
        self.assertEqual(3, strategy_version())

    def test_web_cache_predicate_matches_module_decision(self):
        # web voice/generate 的预判（含数字且非纯英文 → 4）必须覆盖所有发生转换的输入，
        # 绝不让转换过的场景命中 strategyVersion=3 的旧缓存。
        def web_predict(text: str) -> int:
            has_digits = re.search(r"\d", text) is not None
            has_chinese = re.search(r"[㐀-鿿]", text) is not None
            has_ascii_letter = re.search(r"[A-Za-z]", text) is not None
            return 4 if has_digits and (has_chinese or not has_ascii_letter) else 3

        for source, _ in SAMPLES + BOUNDS:
            with self.subTest(source=source):
                changed = normalize_numbers(source).changed
                predicted = web_predict(source)
                if changed:
                    self.assertEqual(4, predicted, f"转换场景必须判 4: {source}")
                else:
                    self.assertIn(predicted, (3, 4), source)


class SourceWiringTests(unittest.TestCase):
    """main.py 两处接线的源码契约，防止静默回退。"""

    @staticmethod
    def _main_source() -> str:
        from pathlib import Path

        return (Path(__file__).resolve().parents[1] / "app" / "main.py").read_text(encoding="utf-8")

    def test_synthesize_wiring_present(self):
        source = self._main_source()
        self.assertIn("normalize_with_readings(segment_text, segment_readings, f5_vocab)", source)
        self.assertIn('"strategyVersion": 4 if outcome.normalized else strategy_version()', source)

    def test_align_wiring_present(self):
        source = self._main_source()
        self.assertIn("merge_aligned_words(words, conversion, align_text)", source)
        self.assertIn("tone_targets_for_converted(tone_targets, conversion)", source)


if __name__ == "__main__":
    unittest.main()
