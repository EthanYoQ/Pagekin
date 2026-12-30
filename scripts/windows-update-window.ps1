param([string]$Repository, [string]$EvidenceRoot, [string]$Synthetic)
$ErrorActionPreference = 'Stop'
$sw = [Diagnostics.Stopwatch]::StartNew()
$report = [ordered]@{ sourceObserved = $false; menuBound = $false; missingSamples = 0; missingWhileLinked = 0; menuMissing = 0; restored = $false; durationMs = 0; maxSampleGapMs = 0 }
$exe = $null
$link = $null
$stamp = -1
$gap = -1
$lastSearch = -1000
while (![IO.File]::Exists((Join-Path $EvidenceRoot 'stop-observer'))) {
  if ($sw.Elapsed.TotalMinutes -gt 40) { break }
  if (!$exe) {
    if ($Synthetic) {
      $exe = Join-Path $Synthetic 'fixture.exe'
      $link = Join-Path $Synthetic 'fixture.lnk'
    } else {
      $cache = Join-Path $Repository '.runtime/.cache'
      $exe = Get-ChildItem -LiteralPath $cache -Directory -Filter 'update-e2e-*' -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName 'installed-app/书童.exe' } |
        Where-Object { [IO.File]::Exists($_) } | Select-Object -First 1
    }
    if (!$exe) { Start-Sleep -Milliseconds 150; continue }
    $report.sourceObserved = $true
  }
  $now = $sw.ElapsedMilliseconds
  $present = [IO.File]::Exists($exe)
  if (!$link -and $present -and ($now - $lastSearch) -gt 600) {
    $lastSearch = $now
    $shell = New-Object -ComObject WScript.Shell
    foreach ($k in 'Programs','CommonPrograms') {
      $dir = [Environment]::GetFolderPath($k)
      $candidates = Get-ChildItem -LiteralPath $dir -Recurse -Filter '*.lnk' -File -ErrorAction SilentlyContinue |
        Where-Object { $_.BaseName -match '书童|Pagekin' }
      foreach ($l in $candidates) {
        if ($shell.CreateShortcut($l.FullName).TargetPath -eq $exe) { $link = $l.FullName; break }
      }
      if ($link) { break }
    }
  }
  if ($link) { $report.menuBound = $true }
  if ($stamp -ge 0) { $report.maxSampleGapMs = [Math]::Max([long]$report.maxSampleGapMs,[long]($now - $stamp)) }
  $stamp = $now
  $linked = $link -and [IO.File]::Exists($link)
  if ($link -and !$linked) { $report.menuMissing++ }
  if (!$present) {
    if ($gap -lt 0) { $gap = $now }
    $report.missingSamples++
    if ($linked) { $report.missingWhileLinked++ }
  } elseif ($gap -ge 0) {
    $report.durationMs += $now - $gap
    $report.restored = $true
    $gap = -1
  }
  Start-Sleep -Milliseconds 30
}
if ($gap -ge 0) { $report.restored = $false }
$report | ConvertTo-Json -Compress
