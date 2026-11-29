/**
 * Windows 注册表 / 桌面快捷方式助手：
 * - 读取、备份、清理 HKCU 卸载项（真实写注册表测试后可完整恢复）；
 * - 桌面 .lnk 检查。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const UNINSTALL_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Zhiying';
export const UNINSTALL_KEY_PS = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Zhiying';

export interface RegistryValue {
  type: string;
  value: string;
}

function runReg(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('reg.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/** 通过 PowerShell（UTF-8 输出）读取注册表，避免 reg.exe 在非 UTF-8 代码页下把中文值读成乱码。 */
function runPowerShellJson(script: string): unknown {
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${script}`],
    { encoding: 'utf8', windowsHide: true, timeout: 20_000 },
  );
  const text = (res.stdout ?? '').trim();
  if (!text || text === 'null') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function keyExists(keyPath = UNINSTALL_KEY): boolean {
  const res = runReg(['query', keyPath]);
  return res.status === 0;
}

/** .NET RegistryValueKind → reg.exe 类型名（#129：保留真实类型）。 */
const REG_TYPES: Record<string, string> = {
  String: 'REG_SZ',
  ExpandString: 'REG_EXPAND_SZ',
  DWord: 'REG_DWORD',
  QWord: 'REG_QWORD',
  MultiString: 'REG_MULTI_SZ',
  Binary: 'REG_BINARY',
  None: 'REG_NONE',
};

/** 读取注册表键的所有值（含真实类型，环境变量不展开）；键不存在返回 null。 */
export function readRegistryValues(keyPath = UNINSTALL_KEY): Record<string, RegistryValue> | null {  const psPath = keyPath.replace(/^HKCU\\/i, 'HKCU:\\').replace(/^HKLM\\/i, 'HKLM:\\');
  const script = [
    `$key='${psPath.replace(/'/g, "''")}';`,
    'if (Test-Path $key) {',
    '  $item = Get-Item -Path $key;',
    '  $items = @();',
    '  foreach ($name in $item.GetValueNames()) {',
    '    $kind = [string]$item.GetValueKind($name);',
    "    $raw = $item.GetValue($name, $null, 'DoNotExpandEnvironmentNames');",
    "    if ($raw -is [byte[]]) { $text = [BitConverter]::ToString($raw).Replace('-', '') } elseif ($raw -is [string[]]) { $text = [string]::Join([char]10, $raw) } else { $text = [string]$raw }",
    '    $items += [pscustomobject]@{ name = $name; type = $kind; value = $text }',
    '  }',
    "  ConvertTo-Json -InputObject @($items) -Compress",
    '} else {',
    "  'null'",
    '}',
  ].join(' ');
  const parsed = runPowerShellJson(script);
  if (!Array.isArray(parsed)) return null;
  const values: Record<string, RegistryValue> = {};
  for (const item of parsed as Array<{ name?: string; type?: string; value?: string }>) {
    if (!item || typeof item.name !== 'string') continue;
    values[item.name] = { type: REG_TYPES[item.type ?? ''] ?? 'REG_SZ', value: item.value ?? '' };
  }
  return values;
}

export function readRegistryValue(name: string, keyPath = UNINSTALL_KEY): string | null {
  const values = readRegistryValues(keyPath);
  if (!values) return null;
  return values[name]?.value ?? null;
}

export function deleteRegistryKey(keyPath = UNINSTALL_KEY): void {
  runReg(['delete', keyPath, '/f']);
}

/**
 * 备份一个可能已存在的键，返回恢复函数。
 * #129：用 `reg export` / `reg import` 原样备份与恢复，保留 REG_DWORD、REG_EXPAND_SZ 等真实类型与子键；
 * 已存在的键若没能备份（backedUp=false），restore() 不会删除它。
 */
export function snapshotAndGuardRegistryKey(keyPath = UNINSTALL_KEY): { restore: () => void; existed: boolean; backedUp: boolean; values: Record<string, RegistryValue> | null } {
  const existed = keyExists(keyPath);
  const values = existed ? readRegistryValues(keyPath) : null;
  let backupDir: string | null = null;
  let backupFile: string | null = null;
  if (existed) {
    backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiying-reg-'));
    const file = path.join(backupDir, 'backup.reg');
    const res = runReg(['export', keyPath, file, '/y']);
    if (res.status === 0 && fs.existsSync(file) && fs.statSync(file).size > 0) backupFile = file;
  }
  const backedUp = !existed || backupFile !== null;
  return {
    existed,
    backedUp,
    values,
    restore: () => {
      if (!backedUp) return;
      try {
        deleteRegistryKey(keyPath);
        if (backupFile && backupDir) {
          const res = runReg(['import', backupFile]);
          if (res.status === 0) fs.rmSync(backupDir, { recursive: true, force: true });
          else process.stderr.write(`注册表恢复失败，备份保留在 ${backupFile}：${res.stderr}\n`);
        }
      } catch {
        /* 清理尽力而为 */
      }
    },
  };
}

/** 测试文件 after() 用：删除本次测试写入的键，再恢复测试前原始状态。 */
export function registerRegistryCleanup(t: { after(fn: () => void): void }, keyPath = UNINSTALL_KEY): void {
  const guard = snapshotAndGuardRegistryKey(keyPath);
  // #129：已有的键没能备份时不要继续，否则测试会改写它，清理时还会删掉用户原有的数据。
  if (!guard.backedUp) throw new Error(`无法备份已有注册表键 ${keyPath}，为避免改写用户数据，已中止测试`);
  t.after(() => guard.restore());
}

/** 当前用户桌面目录（不依赖 WScript，安装器自己会经 WScript 解析，这里用标准路径校验）。 */
export function desktopDirs(): string[] {
  const candidates = [path.join(process.env.USERPROFILE ?? '', 'Desktop'), path.join(process.env.USERPROFILE ?? '', 'OneDrive', 'Desktop')];
  return candidates.filter((p) => p && fs.existsSync(p));
}

/** 查找桌面上的 Zhiying 快捷方式（.lnk）。 */
export function findZhiyingShortcut(): string | null {
  for (const dir of desktopDirs()) {
    for (const name of ['知影.lnk', 'Zhiying.lnk', '知影 Zhiying.lnk']) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return p;
    }
    try {
      for (const entry of fs.readdirSync(dir)) {
        if (/zhiying|知影/i.test(entry) && entry.toLowerCase().endsWith('.lnk')) return path.join(dir, entry);
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** 测试后清理测试创建的快捷方式（只删除本次测试记录到的路径）。 */
export function deleteShortcutIfExists(p: string | null): void {
  if (!p) return;
  try {
    fs.rmSync(p, { force: true });
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// R4 Inno Setup：标准卸载入口（HKCU Uninstall 下的任意 AppId_is1 键）
// ---------------------------------------------------------------------------

export interface UninstallEntry {
  /** 注册表路径（HKCU\\Software\\...\\Uninstall\\<key>） */
  key: string;
  values: Record<string, RegistryValue>;
}

/** 枚举 HKCU 下所有卸载项（Apps & Features 同源），供 Inno 标准 `AppId_is1` 键断言。 */
export function listUninstallEntries(): UninstallEntry[] {
  const script = [
    "$root = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';",
    'if (-not (Test-Path $root)) { "[]"; exit 0 }',
    '$items = @();',
    'foreach ($child in Get-ChildItem $root) {',
    '  $props = Get-ItemProperty -Path $child.PSPath -ErrorAction SilentlyContinue;',
    '  if ($null -eq $props) { continue }',
    '  $values = [ordered]@{};',
    '  foreach ($prop in $props.PSObject.Properties) {',
    "    if ($prop.Name -like 'PS*') { continue }",
    '    $values[$prop.Name] = [string]$prop.Value',
    '  }',
    '  $items += [pscustomobject]@{ key = $child.PSChildName; values = $values }',
    '}',
    'ConvertTo-Json -InputObject @($items) -Depth 6 -Compress',
  ].join(' ');
  const parsed = runPowerShellJson(script);
  if (!Array.isArray(parsed)) return [];
  const entries: UninstallEntry[] = [];
  for (const item of parsed as Array<{ key?: string; values?: Record<string, unknown> }>) {
    if (!item || typeof item.key !== 'string') continue;
    const values: Record<string, RegistryValue> = {};
    for (const [name, value] of Object.entries(item.values ?? {})) {
      values[name] = { type: 'REG_SZ', value: String(value ?? '') };
    }
    entries.push({ key: `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${item.key}`, values });
  }
  return entries;
}

/** 查找 DisplayName/InstallLocation 匹配的卸载项（Inno 用 AppId_is1 键名）。 */
export function findUninstallEntriesForInstallLocation(installRoot: string): UninstallEntry[] {
  const target = path.resolve(installRoot).toLowerCase();
  return listUninstallEntries().filter((entry) => {
    const location = (entry.values.InstallLocation?.value ?? '').toLowerCase().replace(/[\\/]+$/, '');
    return location === target || (entry.values.DisplayName?.value ?? '').includes('知影');
  });
}

/** 删除某个卸载注册表键（测试清理）。 */
export function deleteUninstallEntry(keyPath: string): void {
  runReg(['delete', keyPath, '/f']);
}
