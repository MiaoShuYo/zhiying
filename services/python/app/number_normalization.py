"""#469: context-aware Arabic-number normalization for the local F5 synthesis input.

中文旁白里的阿拉伯数字原样进入 F5 会被按英文数字朗读。本模块只改写**送入模型的
合成文本**，并为每个输出字符保留「输出 → 原文 span」映射，使：

- 合成侧（synthesize_result）能把 readings 重排到转换后文本上（等长契约不破）；
- 对齐侧（/align）能把词级 span 与声调下标映射回原文坐标（字幕仍显示原数字）；
- 原文坐标上的 synthesis_text / replacements / readings 契约（#336）完全不变。

保守策略（issue 要求「歧义宁可保守保留」）：
- 纯英文段不转换（There are 3 tasks. 原样）；
- 转换块的每个汉字读音必须过 F5 词表（``vocab``），任一不中则**整块回退保留数字**，
  合成与对齐两侧传入同一 vocab、同一决策，保证两边文本一致。
"""
from __future__ import annotations

import re
from dataclasses import dataclass

from pypinyin import Style, lazy_pinyin

from .pronunciation import chinese

_DIGITS = '零一二三四五六七八九'


@dataclass(frozen=True)
class NormalizationItem:
    """一个输出字符及其原文来源 span。"""

    char: str
    src_start: int
    src_end: int


@dataclass(frozen=True)
class NormalizationResult:
    text: str
    items: list[NormalizationItem]
    changed: bool

    @property
    def spans(self) -> list[tuple[int, int]]:
        """输出字符 → 原文 [start, end)；同一转换块的所有输出字符共享 span。"""
        return [(item.src_start, item.src_end) for item in self.items]


def _four_digit_to_chinese(value: int) -> str:
    """0..9999 → 中文；组内前导零读「零」，十位 1 在组首读「十」（0015 → 十五）。"""
    if value == 0:
        return ''
    digits = [int(d) for d in f'{value:04d}']
    units = ['千', '百', '十', '']
    out = ''
    zero_pending = False
    for index, digit in enumerate(digits):
        if digit == 0:
            zero_pending = True
            continue
        if zero_pending and out:
            out += '零'
        zero_pending = False
        if digit == 1 and index == 2 and not out:
            out += '十'
        else:
            out += _DIGITS[digit] + units[index]
    return out


def _int_to_chinese(value: int) -> str:
    """整数 → 中文读法（负数前置「负」；≥10^16 逐位读，保持可解释）。"""
    if value < 0:
        return '负' + _int_to_chinese(-value)
    if value == 0:
        return '零'
    if value >= 10 ** 16:
        return _digits_to_chinese(str(value))
    groups: list[int] = []
    rest = value
    while rest > 0:
        groups.append(rest % 10000)
        rest //= 10000
    big_units = ['', '万', '亿']
    parts: list[str] = []
    for index in range(len(groups) - 1, -1, -1):
        group = groups[index]
        if group == 0:
            continue
        part = _four_digit_to_chinese(group) + big_units[index]
        # 低组不足千位时组间补一个零（10001 → 一万零一）。
        if parts and group < 1000:
            part = '零' + part
        parts.append(part)
    return ''.join(parts)


def _digits_to_chinese(digits: str) -> str:
    """逐位读出（007 → 零零七、8080 → 八零八零、IP 192.168.1.1 → 一九二点一六八点一一）。"""
    return ''.join(_DIGITS[int(d)] for d in digits)


def _reading_for_block(text: str) -> list[str]:
    """块输出的汉字读音（tone3 + 变调），与字符等长；非汉字保留原字符。"""
    return lazy_pinyin(text, style=Style.TONE3, neutral_tone_with_five=True, tone_sandhi=True,
                       errors=lambda chars: list(chars))


def _decimal_reading(number: str) -> str:
    """3.5 → 三点五；99.9 → 九十九点九（小数部分逐位读）。"""
    int_part, _, fraction = number.partition('.')
    out = _int_to_chinese(int(int_part or '0')) + '点'
    return out + ''.join(_DIGITS[int(d)] for d in fraction)


def _percent_reading(number: str) -> str:
    body = number.strip().rstrip('%％').strip()
    if '.' in body:
        reading = _decimal_reading(body)
    else:
        reading = _int_to_chinese(int(body))
    return '百分之' + reading


def _money_reading(int_part: str, fraction: str) -> str:
    """12.50 元 → 十二元五角；12.05 元 → 十二元零五分；12.00 元 → 十二元。"""
    out = _int_to_chinese(int(int_part)) + '元'
    jiao, fen = int(fraction[0]), int(fraction[1])
    if jiao:
        out += _DIGITS[jiao] + '角'
    if fen:
        out += ('' if jiao else '零') + _DIGITS[fen] + '分'
    return out


# ── 规则表：按位置先具体后一般；handler 在 pos 处 match，返回 (消费长度, 整块读法)。
# 每条规则的整个 match 是一个转换块，块内所有输出字符共享原文 span，词级合并据此归组。

_TIME = re.compile(r'(\d{1,2}):(\d{2})(?::(\d{2}))?')
_IP = re.compile(r'\d{1,3}(?:\.\d{1,3}){3}')
_YEAR = re.compile(r'\d{4}年')
_MONTH = re.compile(r'\d{1,2}月')
_DAY = re.compile(r'\d{1,2}日')
_VERSION_V = re.compile(r'[Vv]\d+(?:\.\d+)+')
_VERSION_BARE = re.compile(r'\d+(?:\.\d+){2,}')
_PORT = re.compile(r'(端口号|端口|PORT)\D{0,4}(\d{3,})')
_PERCENT = re.compile(r'\d+(?:\.\d+)?\s*[%％]')
_NEGATIVE = re.compile(r'(?<![0-9A-Za-z.])-\d+(?:\.\d+)?')
_MONEY = re.compile(r'(\d+)\.(\d{2})([元块])')
_DECIMAL = re.compile(r'\d+\.\d+')
_LEADING_ZERO = re.compile(r'0\d+')
_ORDINAL = re.compile(r'第\d+')
_INTEGER = re.compile(r'\d+')


def _clock_reading(digit_text: str) -> str:
    """时钟位读法：09 → 九（小时去前导零）；05 → 零五（分/秒保留前导零逐位）。"""
    return _digits_to_chinese(digit_text) if len(digit_text) > 1 and digit_text.startswith('0') else _int_to_chinese(int(digit_text))


def _rule_time(text: str, pos: int) -> tuple[int, str] | None:
    m = _TIME.match(text, pos)
    if not m:
        return None
    spoken = f'{_int_to_chinese(int(m.group(1)))}点{_clock_reading(m.group(2))}分'
    if m.group(3) is not None:
        spoken += f'{_clock_reading(m.group(3))}秒'
    return m.end(0) - pos, spoken


def _rule_ip(text: str, pos: int) -> tuple[int, str] | None:
    m = _IP.match(text, pos)
    if not m:
        return None
    groups = m.group(0).split('.')
    return m.end(0) - pos, '点'.join(_digits_to_chinese(group) for group in groups)


def _rule_year(text: str, pos: int) -> tuple[int, str] | None:
    m = _YEAR.match(text, pos)
    if not m:
        return None
    return m.end(0) - pos, _digits_to_chinese(text[m.start():m.start() + 4]) + '年'


def _rule_month(text: str, pos: int) -> tuple[int, str] | None:
    m = _MONTH.match(text, pos)
    if not m:
        return None
    return m.end(0) - pos, _int_to_chinese(int(m.group()[:-1])) + '月'


def _rule_day(text: str, pos: int) -> tuple[int, str] | None:
    m = _DAY.match(text, pos)
    if not m:
        return None
    return m.end(0) - pos, _int_to_chinese(int(m.group()[:-1])) + '日'


def _rule_version_v(text: str, pos: int) -> tuple[int, str] | None:
    m = _VERSION_V.match(text, pos)
    if not m:
        return None
    raw = m.group(0)
    prefix = raw[0]
    segments = raw[1:].split('.')
    # 分段按中文读出且用「点」连接（V1.9.3 → V一点九点三），不合并成小数。
    return m.end(0) - pos, prefix + '点'.join(_int_to_chinese(int(segment)) for segment in segments)


def _rule_version_bare(text: str, pos: int) -> tuple[int, str] | None:
    m = _VERSION_BARE.match(text, pos)
    if not m:
        return None
    segments = m.group(0).split('.')
    return m.end(0) - pos, '点'.join(_int_to_chinese(int(segment)) for segment in segments)


def _rule_port(text: str, pos: int) -> tuple[int, str] | None:
    m = _PORT.match(text, pos)
    if not m:
        return None
    # group(0) = 端口前缀 + 中间非数字（如「为」）+ 数字；中间原样保留，数字逐位读。
    digits = m.group(2)
    middle_text = m.group(0)[len(m.group(1)):-len(digits)]
    return m.end(0) - pos, m.group(1) + middle_text + _digits_to_chinese(digits)


def _rule_percent(text: str, pos: int) -> tuple[int, str] | None:
    m = _PERCENT.match(text, pos)
    if not m:
        return None
    return m.end(0) - pos, _percent_reading(m.group(0))


def _rule_negative(text: str, pos: int) -> tuple[int, str] | None:
    m = _NEGATIVE.match(text, pos)
    if not m:
        return None
    body = m.group(0)[1:]
    reading = _decimal_reading(body) if '.' in body else _int_to_chinese(int(body))
    return m.end(0) - pos, '负' + reading


def _rule_money(text: str, pos: int) -> tuple[int, str] | None:
    m = _MONEY.match(text, pos)
    if not m:
        return None
    spoken = _money_reading(m.group(1), m.group(2))
    if m.group(3) == '块':
        spoken = spoken[:-1] + '块'
    return m.end(0) - pos, spoken


def _rule_decimal(text: str, pos: int) -> tuple[int, str] | None:
    m = _DECIMAL.match(text, pos)
    if not m:
        return None
    return m.end(0) - pos, _decimal_reading(m.group(0))


def _rule_leading_zero(text: str, pos: int) -> tuple[int, str] | None:
    m = _LEADING_ZERO.match(text, pos)
    if not m:
        return None
    return m.end(0) - pos, _digits_to_chinese(m.group(0))


def _rule_ordinal(text: str, pos: int) -> tuple[int, str] | None:
    m = _ORDINAL.match(text, pos)
    if not m:
        return None
    return m.end(0) - pos, '第' + _int_to_chinese(int(m.group()[1:]))


def _rule_integer(text: str, pos: int) -> tuple[int, str] | None:
    m = _INTEGER.match(text, pos)
    if not m:
        return None
    return m.end(0) - pos, _int_to_chinese(int(m.group(0)))


_RULES = (
    _rule_time, _rule_ip, _rule_year, _rule_month, _rule_day,
    _rule_version_v, _rule_version_bare, _rule_port, _rule_percent,
    _rule_negative, _rule_money, _rule_decimal, _rule_leading_zero,
    _rule_ordinal, _rule_integer,
)


def _block_vocab_ok(spoken: str, vocab: frozenset[str]) -> bool:
    """转换块的每个汉字读音都必须在 F5 词表内，否则该块回退保留数字。"""
    for char, reading in zip(spoken, _reading_for_block(spoken)):
        if chinese(char) and reading not in vocab:
            return False
    return True


def normalize_numbers(text: str, vocab: frozenset[str] | None = None) -> NormalizationResult:
    """把 text 中符合规则的阿拉伯数字改写为中文读法；纯英文段原样返回。

    ``vocab`` 给定时，转换块读音不过词表即整块回退（合成/对齐两侧必须传同一 vocab）。
    """
    items = [NormalizationItem(char, index, index + 1) for index, char in enumerate(text)]
    if not text:
        return NormalizationResult(text, items, False)
    # 纯英文句（含拉丁字母但无中文）保持原样；纯数字/中英混排照常转换。
    if not any(chinese(char) for char in text) and any(char.isascii() and char.isalpha() for char in text):
        return NormalizationResult(text, items, False)

    out: list[str] = []
    out_items: list[NormalizationItem] = []
    changed = False
    index = 0
    length = len(text)
    while index < length:
        spoken: str | None = None
        consumed = 0
        for rule in _RULES:
            matched = rule(text, index)
            if matched is None:
                continue
            consumed, candidate = matched
            if vocab is not None and not _block_vocab_ok(candidate, vocab):
                # 保守回退：整块保留原文数字（合成与对齐用同一决策，文本一致）。
                spoken = None
                break
            spoken = candidate
            break
        if spoken is None and consumed:
            # 规则命中但词表校验失败：原样输出该块，继续处理后续文本。
            for offset in range(consumed):
                char = text[index + offset]
                out.append(char)
                out_items.append(NormalizationItem(char, index + offset, index + offset + 1))
            index += consumed
            continue
        if spoken is None:
            char = text[index]
            out.append(char)
            out_items.append(NormalizationItem(char, index, index + 1))
            index += 1
            continue
        for char in spoken:
            out.append(char)
            out_items.append(NormalizationItem(char, index, index + consumed))
        index += consumed
        changed = True
    return NormalizationResult(''.join(out), out_items, changed)


def normalize_with_readings(text: str, readings: list[str], vocab: frozenset[str] | None = None) -> tuple[str, list[str], bool]:
    """转换 text 并把逐字 readings 重排到转换后文本（长度与输出等长）。

    - 未转换字符：沿用原 readings（多音字纠音/词典读音不丢）；
    - 转换块新汉字：pypinyin tone3+变调（与 resolve 同一套参数）；
    - readings 缺位时补空串，绝不让长度错位进 f5_pronunciation。
    """
    result = normalize_numbers(text, vocab)
    if not result.changed:
        return text, list(readings), False

    out_readings: list[str] = []
    items = result.items
    cursor = 0
    while cursor < len(items):
        span = (items[cursor].src_start, items[cursor].src_end)
        end = cursor
        while end < len(items) and (items[end].src_start, items[end].src_end) == span:
            end += 1
        block_text = result.text[cursor:end]
        source_slice = text[span[0]:span[1]]
        if source_slice == block_text:
            # 未转换的 1:1 区段：逐字沿用原读音。
            for offset, _ in enumerate(block_text):
                source_index = span[0] + offset
                out_readings.append(readings[source_index] if source_index < len(readings) else '')
        else:
            out_readings.extend(_reading_for_block(block_text))
        cursor = end
    return result.text, out_readings, True


def tone_targets_for_converted(tone_targets: list[str], result: NormalizationResult) -> list[str]:
    """源坐标声调目标 → 转换文本坐标（每个输出字符取其原文 span 首字符的目标）。

    数字转换块的原文首字符是数字，其目标恒为空串 → 数字读音不做声调复核（#371 范围）。
    """
    return [tone_targets[item.src_start] if item.src_start < len(tone_targets) else '' for item in result.items]


def merge_aligned_words(words: list[dict], result: NormalizationResult, source_text: str) -> list[dict]:
    """把转换文本坐标上的逐词结果合并回原文坐标（web 的 indexOf 单调匹配依赖文本可定位）。

    同一转换块的连续词合并为一个词，text 取原文子串（如 09:30、100、2026 年），
    时间取首末；1:1 字符保持原样。``words`` 与 result.items 中「保留字符」一一对应
    （与 _alignment_tone_spans 相同的 kept 谓词）。
    """
    kept = [
        offset for offset, char in enumerate(result.text)
        if not char.isspace() and not re.match(r'[^\w\s㐀-鿿]', char)
    ]
    if len(kept) != len(words):
        # 对不齐时宁可返回原词表（调用方已有逐词失败回退），不写错字幕。
        return words
    merged: list[dict] = []
    cursor = 0
    while cursor < len(words):
        span = result.spans[kept[cursor]]
        end = cursor + 1
        while end < len(words) and result.spans[kept[end]] == span:
            end += 1
        chunk = words[cursor:end]
        merged.append({
            **chunk[0],
            'text': source_text[span[0]:span[1]],
            'start': min(word['start'] for word in chunk),
            'end': max(word['end'] for word in chunk),
        })
        cursor = end
    return merged
