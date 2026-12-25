# Runs every spike variant and stores each output under .spikes/surface/out/.
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$here = Split-Path -Parent $PSCommandPath
$runner = Join-Path $here 'run-electron.ps1'
$spike = Join-Path $here 'spike-loop.mjs'
$out = Join-Path $here 'out'
New-Item -ItemType Directory -Force -Path $out | Out-Null
$utf8 = [System.Text.UTF8Encoding]::new($false)

$variants = @(
  @{ id = '1-system-pre-step';   flags = @('--marker=system', '--hook=pre-step') },
  @{ id = '2-user-pre-step';     flags = @('--marker=user',   '--hook=pre-step') },
  @{ id = '3-system-request';    flags = @('--marker=system', '--hook=request') },
  @{ id = '4-user-compaction-prepend';    flags = @('--marker=user', '--hook=pre-step', '--with-compaction') },
  @{ id = '5-user-compaction-no-prepend'; flags = @('--marker=user', '--hook=pre-step', '--with-compaction', '--no-prepend') },
  @{ id = '6-user-neg-checkpoint';        flags = @('--marker=user', '--hook=pre-step', '--neg-checkpoint') }
)
$summary = @()
foreach ($v in $variants) {
  $tmp = Join-Path $here ('tmp\' + $v.id)
  if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
  foreach ($phase in @('run', 'replay')) {
    $file = Join-Path $out ($v.id + '.' + $phase + '.txt')
    $text = (& pwsh -NoProfile -File $runner $spike $phase $tmp @($v.flags) 2>&1 | ForEach-Object { "$_" }) -join "`n"
    [System.IO.File]::WriteAllText($file, $text, $utf8)
    $passed = ([regex]::Match($text, '== (\d+)/(\d+) checks passed ==')).Groups
    $fails = ([regex]::Matches($text, '(?m)^FAIL  (.+?)  -- ' + "|" + '(?m)^FAIL  (.+)$')).Count
    $failLines = ([regex]::Matches($text, '(?m)^FAIL  [^\r\n]*') | ForEach-Object { $_.Value.Substring(0, [Math]::Min(150, $_.Value.Length)) }) -join ' || '
    $summary += [pscustomobject]@{ variant = $v.id; phase = $phase; passed = $passed[1].Value + '/' + $passed[2].Value; failures = $failLines }
  }
}
$summary | ForEach-Object { "{0,-34} {1,-7} {2,-7} {3}" -f $_.variant, $_.phase, $_.passed, $_.failures }
