"""进程内存读取与采样工具（#334）。

不引入第三方依赖：Windows 用 ctypes 调 `GetProcessMemoryInfo`，Linux 读 `/proc/self/status`，
其他平台退回 `resource.getrusage`。所有读取失败都返回 0.0 / None，绝不让探测影响主流程。
"""
from __future__ import annotations

import os
import sys
import threading
import time

MIB = 1024.0 * 1024.0

_WINDOWS_API: object | None = None


def _load_windows_api():
    """惰性初始化 psapi/kernel32；失败缓存为 False，避免每次采样重复尝试。"""
    global _WINDOWS_API
    if os.name != "nt":
        return None
    if _WINDOWS_API is not None:
        return _WINDOWS_API or None
    try:
        import ctypes
        from ctypes import wintypes

        class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
            _fields_ = [
                ("cb", wintypes.DWORD),
                ("PageFaultCount", wintypes.DWORD),
                ("PeakWorkingSetSize", ctypes.c_size_t),
                ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t),
                ("PeakPagefileUsage", ctypes.c_size_t),
            ]

        psapi = ctypes.WinDLL("psapi", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESS_MEMORY_COUNTERS), wintypes.DWORD]
        psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        _WINDOWS_API = (ctypes, PROCESS_MEMORY_COUNTERS, psapi, kernel32)
    except Exception:
        _WINDOWS_API = False
    return _WINDOWS_API or None


def _windows_memory() -> tuple[float, float] | None:
    api = _load_windows_api()
    if api is None:
        return None
    try:
        ctypes, counters_type, psapi, kernel32 = api
        counters = counters_type()
        counters.cb = ctypes.sizeof(counters_type)
        if not psapi.GetProcessMemoryInfo(kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
            return None
        return counters.WorkingSetSize / MIB, counters.PeakWorkingSetSize / MIB
    except Exception:
        return None


def _proc_status_memory() -> tuple[float, float] | None:
    """Linux：VmRSS 为当前 RSS，VmHWM 为进程生命周期峰值，单位 kB。"""
    try:
        rss = None
        peak = None
        with open("/proc/self/status", "r", encoding="ascii", errors="ignore") as handle:
            for line in handle:
                if line.startswith("VmRSS:"):
                    rss = float(line.split()[1]) / 1024.0
                elif line.startswith("VmHWM:"):
                    peak = float(line.split()[1]) / 1024.0
        if rss is None:
            return None
        return rss, max(rss, peak or rss)
    except (OSError, ValueError, IndexError):
        return None


def _resource_peak_mb() -> float | None:
    try:
        import resource
    except ImportError:
        return None
    try:
        peak = float(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    except (OSError, ValueError):
        return None
    # Linux/BSD 报告 kB，macOS 报告字节。
    return peak / MIB if sys.platform == "darwin" else peak / 1024.0


def _probe_memory() -> tuple[float, float] | None:
    value = _windows_memory()
    if value is not None:
        return value
    value = _proc_status_memory()
    if value is not None:
        return value
    peak = _resource_peak_mb()
    if peak is not None:
        return peak, peak
    return None


def current_rss_mb() -> float:
    probe = _probe_memory()
    return round(probe[0], 1) if probe is not None else 0.0


def peak_rss_mb() -> float:
    probe = _probe_memory()
    return round(probe[1], 1) if probe is not None else 0.0


class MemorySampler:
    """后台线程每 250ms 采样一次当前 RSS，用上下文管理器框住一次生成。"""

    def __init__(self, interval_seconds: float = 0.25) -> None:
        self.interval_seconds = max(0.01, float(interval_seconds))
        self.result: dict = {"baselineMb": 0.0, "peakMb": 0.0, "deltaMb": 0.0}
        self._baseline = 0.0
        self._peak = 0.0
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def _sample(self) -> None:
        try:
            value = current_rss_mb()
        except Exception:
            return
        with self._lock:
            if value > self._peak:
                self._peak = value

    def _run(self) -> None:
        while not self._stop.wait(self.interval_seconds):
            self._sample()

    def __enter__(self) -> "MemorySampler":
        self._baseline = current_rss_mb()
        self._peak = self._baseline
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="memory-sampler", daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2)
            self._thread = None
        # 收尾再采样一次，保证极短任务也有峰值。
        self._sample()
        with self._lock:
            baseline, peak = self._baseline, self._peak
        self.result = {
            "baselineMb": round(baseline, 1),
            "peakMb": round(peak, 1),
            "deltaMb": round(max(0.0, peak - baseline), 1),
        }


if __name__ == "__main__":
    print({"rssMb": current_rss_mb(), "peakRssMb": peak_rss_mb()})
    with MemorySampler() as sampler:
        time.sleep(0.6)
    print(sampler.result)
