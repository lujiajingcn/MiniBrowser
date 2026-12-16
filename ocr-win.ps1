param(
  [Parameter(Mandatory = $true)][string]$ImagePath,
  [string]$Lang = 'zh-Hans-CN'
)

# Windows system OCR (Windows.Media.Ocr) command-line wrapper.
# Invoked by MiniBrowser main process via a PowerShell child process.
# Input: an image path. stdout: recognized plain text (UTF-8) only.
# On failure: writes [OCR_ERROR] to stderr and exits non-zero.
#
# NOTE: Keep this file ASCII-only. Windows PowerShell 5.1 reads BOM-less
# scripts as ANSI, so non-ASCII literals would be mangled and break parsing.

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Fail([string]$msg) {
  [Console]::Error.WriteLine('[OCR_ERROR] ' + $msg)
  exit 2
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime

  # WinRT async operations must be converted to .NET Tasks to wait synchronously.
  $asTaskGeneric = $null
  $asTaskMethods = @([System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition })
  foreach ($m in $asTaskMethods) {
    $pars = $m.GetParameters()
    if ($pars.Count -eq 1 -and $pars[0].ParameterType.IsGenericType -and
        $pars[0].ParameterType.GetGenericTypeDefinition().Name -like 'IAsyncOperation*') {
      $asTaskGeneric = $m
      break
    }
  }
  if ($null -eq $asTaskGeneric) { Fail 'AsTask extension method not found' }

  function Await($op, [type]$resultType) {
    $method = $asTaskGeneric.MakeGenericMethod($resultType)
    $task = $method.Invoke($null, [object[]]@($op))
    $task.Wait(-1) | Out-Null
    return $task.Result
  }

  [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
  [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime] | Out-Null
  [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime] | Out-Null
  [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null
  [Windows.Storage.Streams.DataWriter, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null

  if (-not (Test-Path -LiteralPath $ImagePath -PathType Leaf)) { Fail ('image not found: ' + $ImagePath) }

  # Load the image through an in-memory stream. StorageFile.GetFileFromPathAsync
  # is avoided on purpose: on PowerShell 5.1 it mangles the path string (WinRT
  # marshaling bug) and fails with a bogus "path too long" error.
  $bytes = [System.IO.File]::ReadAllBytes($ImagePath)
  $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
  $writer = [Windows.Storage.Streams.DataWriter]::new($stream.GetOutputStreamAt(0))
  $writer.WriteBytes($bytes)
  Await ($writer.StoreAsync()) ([System.UInt32]) | Out-Null
  $null = $writer.FlushAsync()
  $stream.Seek(0) | Out-Null

  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

  $engine = $null
  try {
    $langObj = [Windows.Globalization.Language]::new($Lang)
    if ($null -ne $langObj) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langObj) }
  } catch { }
  if ($null -eq $engine) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  }
  if ($null -eq $engine) { Fail ('no OCR engine available for language ' + $Lang) }

  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  if ($null -eq $result) { Fail 'OCR returned null result' }

  # Windows OCR inserts spaces between CJK glyph groups; collapse them so the
  # text reads naturally while preserving spaces inside Latin words.
  $text = [string]$result.Text
  $text = $text -replace '(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])', ''
  [Console]::Out.WriteLine($text)
}
catch {
  Fail $_.Exception.Message
}
