"""同音替字兜底（#336 / V1.9.2）。

只作用于「合成输入」：``apply_fallbacks`` 返回合成文本与替换表，原始旁白、字幕、
分镜、导出文本、参考音色文本一律不改。替换表按字符位置等长映射，供 Web 在字幕
对齐后把 wordTimings 文本还原成原字（时间轴不变）。

表项约束（见 doc/V1.9.2_issues.md §2.4.2）：
- 只收高风险多音字，且替字与原字为**等长单字**、同声母/同韵母/同声调；
- key 是 ``(原字, 目标读音)``，因此同一多音字的不同语境不会互相覆盖；
- 每个替字在合成前都会用 pypinyin 复核读音一致，表项写错只会跳过，不会硬换。

验证状态：替字与读音的同音关系已由 pypinyin 复核，且目标 token 已核对存在于本地
F5 词表；**实际发音改善仍需预标注样本 + 人工抽样**（§2.4.6），本模块不宣称已验证。
"""

from __future__ import annotations

import logging
from dataclasses import dataclass

from pypinyin import Style, pinyin

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Replacement:
    """一处等长同音替字；index 是原文本中的字符位置。"""

    index: int
    original: str
    replacement: str
    reading: str


# (原字, 目标读音) -> 同音替字。读音用 tone3（数字声调），与 resolve 输出一致。
# 样本：银行 yin2 hang2 / 重复 chong2 fu4 / 长大 zhang3 da4 /
#       音乐 yin1 yue4 / 归还 gui1 huan2 / 数据 shu4 ju4。
# 以上样本仅验证同音同调关系与 F5 token 存在，实际发音改善待 §2.4.6 人工抽样。
FALLBACK_TABLE: dict[tuple[str, str], str] = {
    ('行', 'hang2'): '航',   # 银行/行业 → 航 hang2（同音同调）
    ('重', 'chong2'): '崇',  # 重新/重复 → 崇 chong2
    ('长', 'zhang3'): '掌',  # 长大/成长 → 掌 zhang3
    ('乐', 'yue4'): '岳',    # 音乐/乐器 → 岳 yue4
    ('还', 'huan2'): '环',   # 归还/还给 → 环 huan2
    ('数', 'shu4'): '术',    # 数据/数量 → 术 shu4
}


def _is_chinese(char: str) -> bool:
    return '\u3400' <= char <= '\u9fff'


def _normalized_reading(reading: object) -> str:
    return reading.strip().lower() if isinstance(reading, str) else ''


def _reading_matches(char: str, reading: str) -> bool:
    """复核替字读音一致：同声母/韵母/声调，避免表项笔误换出不同读音。"""
    return reading in pinyin(char, style=Style.TONE3, heteronym=True, neutral_tone_with_five=True)[0]


def plan_fallbacks(text: str, readings: list[str]) -> list[Replacement]:
    """只读规划：找出可替换的位置，不修改 text。

    readings 必须与 text 等长（逐字符读音）；不一致时跳过并记 warning，不阻断合成。
    """
    if not isinstance(text, str):
        raise TypeError('text 必须是字符串')
    if not isinstance(readings, (list, tuple)):
        raise TypeError('readings 必须是字符串列表')
    if len(readings) != len(text):
        logger.warning('读音数量(%s)与文本长度(%s)不一致，已跳过同音替字兜底', len(readings), len(text))
        return []

    planned: list[Replacement] = []
    for index, char in enumerate(text):
        reading = _normalized_reading(readings[index])
        if not reading or not _is_chinese(char):
            continue
        replacement = FALLBACK_TABLE.get((char, reading))
        if replacement is None:
            continue
        if len(replacement) != 1 or not _is_chinese(replacement) or replacement == char:
            logger.warning('替字表项 %s(%s) → %s 不是等长单字，已跳过', char, reading, replacement)
            continue
        if not _reading_matches(replacement, reading):
            logger.warning('替字表项 %s(%s) → %s 读音不一致，已跳过', char, reading, replacement)
            continue
        planned.append(Replacement(index=index, original=char, replacement=replacement, reading=reading))
    return planned


def apply_fallbacks(text: str, readings: list[str]) -> tuple[str, list[Replacement]]:
    """返回 (合成专用文本, 替换表)；原文保持不变，调用方自行保存原文本。"""
    replacements = plan_fallbacks(text, readings)
    if not replacements:
        return text, []
    chars = list(text)
    for replacement in replacements:
        chars[replacement.index] = replacement.replacement
    return ''.join(chars), replacements


def restore_replacements(text: str, replacements: list[Replacement]) -> str:
    """把替字文本按位置还原成原字；位置不匹配时跳过并记 warning，不吞掉文本。"""
    if not replacements:
        return text
    chars = list(text)
    for replacement in replacements:
        index = replacement.index
        if 0 <= index < len(chars) and chars[index] == replacement.replacement:
            chars[index] = replacement.original
        else:
            logger.warning('替字恢复跳过：位置 %s 不是预期的「%s」', index, replacement.replacement)
    return ''.join(chars)
