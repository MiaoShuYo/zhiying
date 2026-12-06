$ErrorActionPreference = 'Stop'

$partNames = @(
  'Zhiying-Setup.exe.part01',
  'Zhiying-Setup.exe.part02'
)
$expectedSize = [long]3583041888
$expectedSha256 = '18508ae0fe678959bf617e00e85033dfdf19976c0275122e383d79ed6b220084'
$outputPath = Join-Path $PSScriptRoot 'Zhiying-Setup.exe'

$partPaths = foreach ($partName in $partNames) {
  $partPath = Join-Path $PSScriptRoot $partName
  if (-not (Test-Path -LiteralPath $partPath -PathType Leaf)) {
    throw "Missing installer part: $partName"
  }
  $partPath
}

if (Test-Path -LiteralPath $outputPath) {
  throw "Output already exists. Move or rename it first: $outputPath"
}

$writtenSize = [long]0
$output = $null
try {
  $output = [System.IO.File]::Open(
    $outputPath,
    [System.IO.FileMode]::CreateNew,
    [System.IO.FileAccess]::Write,
    [System.IO.FileShare]::None
  )
  $buffer = New-Object byte[] 16777216

  foreach ($partPath in $partPaths) {
    $input = [System.IO.File]::OpenRead($partPath)
    try {
      while (($read = $input.Read($buffer, 0, $buffer.Length)) -gt 0) {
        $output.Write($buffer, 0, $read)
        $writtenSize += $read
      }
    } finally {
      $input.Dispose()
    }
  }

  $output.Flush()
  $output.Dispose()
  $output = $null

  if ($writtenSize -ne $expectedSize) {
    throw "Unexpected installer size: $writtenSize bytes (expected $expectedSize)"
  }

  $actualSha256 = (Get-FileHash -LiteralPath $outputPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualSha256 -ne $expectedSha256) {
    throw "Installer SHA-256 mismatch: $actualSha256"
  }

  Write-Host "Installer restored and verified: $outputPath"
  Write-Host "Size: $writtenSize bytes"
  Write-Host "SHA-256: $actualSha256"
} catch {
  if ($null -ne $output) {
    $output.Dispose()
    $output = $null
  }
  if (Test-Path -LiteralPath $outputPath) {
    Remove-Item -LiteralPath $outputPath -Force
  }
  throw
}
