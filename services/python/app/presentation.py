"""Discover the same local converters used by PPT import."""
import os
import shutil
from pathlib import Path
from typing import Iterable

MISSING_RENDERER = '保留原页画面需要安装 PowerPoint 或 LibreOffice；选择“提取内容重建”即可继续。'

# LibreOffice 的 UNO 安装目录也写在注册表里：自定义安装路径（如 D:\Program Files）时，
# PATH 和默认 Program Files 都可能查不到，这是本 bug 的根因。
LIBREOFFICE_INSTALL_SUBKEYS = [
    r'SOFTWARE\LibreOffice\UNO\InstallPath',
    r'SOFTWARE\WOW6432Node\LibreOffice\UNO\InstallPath',
]
LIBREOFFICE_APP_PATH_SUBKEYS = [
    r'SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\soffice.exe',
]
POWERPOINT_APP_PATH_SUBKEYS = [
    r'SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\POWERPNT.EXE',
]


def _windows_registry_values(subkeys: Iterable[str]) -> list[str]:
    """读取每个 subkey 的默认值（HKLM 与 HKCU 都查）。

    非 Windows 直接返回空；缺键、权限错误等一律吞掉，探测逻辑不能因为注册表异常崩溃。
    单独抽成函数便于测试 mock，不影响真实安装环境。
    """
    if os.name != 'nt':
        return []
    try:
        import winreg
    except ImportError:
        return []
    values: list[str] = []
    for subkey in subkeys:
        for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
            try:
                with winreg.OpenKey(hive, subkey) as key:
                    value, _ = winreg.QueryValueEx(key, None)
            except OSError:
                continue
            if isinstance(value, str) and value.strip():
                values.append(value.strip())
    return values


def _normalized_path(value: object) -> str | None:
    """去掉空白与 App Paths 里可能存在的包裹引号；空值返回 None。"""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if len(text) >= 2 and text[0] == text[-1] == '"':
        text = text[1:-1].strip()
    return text or None


def _first_existing(paths: Iterable[object]) -> str | None:
    """按顺序返回第一个真实存在的文件；先按 Windows 路径规则去重。"""
    seen: set[str] = set()
    for candidate in paths:
        text = _normalized_path(candidate)
        if text is None:
            continue
        key = os.path.normcase(text)
        if key in seen:
            continue
        seen.add(key)
        path = Path(text)
        if path.is_file():
            return str(path)
    return None


def converters() -> dict[str, str | None]:
    # LibreOffice：PATH、默认/自定义安装根目录、注册表 InstallPath、App Paths。
    roots = [
        os.environ.get('ProgramFiles', r'C:\Program Files'),
        os.environ.get('ProgramFiles(x86)', r'C:\Program Files (x86)'),
        os.environ.get('ProgramW6432'),
    ]
    local_app_data = os.environ.get('LOCALAPPDATA')
    if local_app_data:
        roots.append(str(Path(local_app_data) / 'Programs'))
    install_roots = [root for root in (_normalized_path(value) for value in _windows_registry_values(LIBREOFFICE_INSTALL_SUBKEYS)) if root]
    libre = [
        shutil.which('soffice'),
        *[str(Path(root) / 'LibreOffice/program/soffice.exe') for root in roots if root],
        *[str(Path(root) / 'soffice.exe') for root in install_roots],
        *_windows_registry_values(LIBREOFFICE_APP_PATH_SUBKEYS),
    ]

    # PowerPoint 探测来源保持原语义：PATH、默认 Program Files、App Paths。
    office_roots = [os.environ.get('ProgramFiles', r'C:\Program Files'), os.environ.get('ProgramFiles(x86)', r'C:\Program Files (x86)')]
    powerpoint = [
        shutil.which('POWERPNT.EXE'),
        *[str(Path(root) / 'Microsoft Office/root/Office16/POWERPNT.EXE') for root in office_roots if root],
        *_windows_registry_values(POWERPOINT_APP_PATH_SUBKEYS),
    ]
    return {'libreoffice': _first_existing(libre), 'powerpoint': _first_existing(powerpoint) if os.name == 'nt' else None}


def presentation_capabilities() -> dict:
    found = converters()
    available = any(found.values())
    return {'preservePptx': available, 'message': '' if available else MISSING_RENDERER}
