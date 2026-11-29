param(
  [Parameter(Mandatory = $true)][string]$InputWav,
  [Parameter(Mandatory = $true)][string]$OutputJson,
  [string]$ExpectedPhrase,
  [string]$AlternativePhrase
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$culture = [System.Globalization.CultureInfo]::GetCultureInfo('zh-CN')
$recognizerInfo = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers() |
  Where-Object { $_.Culture.Name -eq 'zh-CN' } |
  Select-Object -First 1
if (-not $recognizerInfo) { throw 'Offline zh-CN SpeechRecognitionEngine is unavailable.' }

$engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($recognizerInfo)
try {
  if (-not [string]::IsNullOrWhiteSpace($ExpectedPhrase) -and -not [string]::IsNullOrWhiteSpace($AlternativePhrase)) {
    $choices = New-Object System.Speech.Recognition.Choices
    $choices.Add($ExpectedPhrase)
    $choices.Add($AlternativePhrase)
    $builder = New-Object System.Speech.Recognition.GrammarBuilder
    $builder.Culture = $culture
    $builder.Append($choices)
    $engine.LoadGrammar([System.Speech.Recognition.Grammar]::new($builder))
    $grammarMode = 'two-choice phrase'
  }
  elseif ([string]::IsNullOrWhiteSpace($ExpectedPhrase)) {
    $engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
    $grammarMode = 'dictation'
  }
  else {
    $builder = New-Object System.Speech.Recognition.GrammarBuilder
    $builder.Culture = $culture
    $builder.Append($ExpectedPhrase)
    $engine.LoadGrammar([System.Speech.Recognition.Grammar]::new($builder))
    $grammarMode = 'fixed phrase'
  }
  $engine.SetInputToWaveFile((Resolve-Path -LiteralPath $InputWav).Path)
  $result = $engine.Recognize()
  $payload = [pscustomobject]@{
    recognizer = $recognizerInfo.Name
    culture = $recognizerInfo.Culture.Name
    grammarMode = $grammarMode
    text = if ($result) { $result.Text } else { '' }
    confidence = if ($result) { [Math]::Round([double]$result.Confidence, 4) } else { 0 }
    semantics = if ($result) { $result.Words | ForEach-Object { [pscustomobject]@{ text = $_.Text; confidence = [Math]::Round([double]$_.Confidence, 4) } } } else { @() }
  }
  $payload | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $OutputJson -Encoding UTF8
}
finally {
  $engine.Dispose()
}
