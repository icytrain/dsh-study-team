# Read-only ASAR lookup wrapper (packaged Electron with ELECTRON_RUN_AS_NODE=1).
#   ./asar.ps1 -Ls <dirInsideAsar>
#   ./asar.ps1 -Grep <fileInsideAsar> <literalTerm> [-Max 40]
param(
  [Parameter(Mandatory)][ValidateSet('Ls','Grep')][string]$Mode,
  [Parameter(Mandatory)][string]$Target,
  [string]$Term,
  [int]$Max = 40
)
$ErrorActionPreference = 'Stop'
$spike = Split-Path $PSScriptRoot -Parent
$outDir = Join-Path $spike 'out'
New-Item -ItemType Directory -Force $outDir | Out-Null
$env:ELECTRON_RUN_AS_NODE = '1'
$env:ASAR_OUT = Join-Path $outDir 'result.txt'
$script = Join-Path $PSScriptRoot 'asar-ls.mjs'
if ($Mode -eq 'Grep') {
  $script = Join-Path $PSScriptRoot 'asar-grep.mjs'
  $env:ASAR_FILE = $Target
  $env:ASAR_TERM = $Term
  $env:ASAR_MAX = "$Max"
} else {
  $env:ASAR_LS_DIR = $Target
}
$p = Start-Process -FilePath $env:DSH_NODE_EXECUTABLE -ArgumentList @($script) -Wait -PassThru -NoNewWindow `
  -RedirectStandardOutput (Join-Path $outDir 'stdout.txt') -RedirectStandardError (Join-Path $outDir 'stderr.txt')
if ($p.ExitCode -ne 0) {
  "asar helper exit=$($p.ExitCode)"
  Get-Content (Join-Path $outDir 'stderr.txt') -Tail 12 | ForEach-Object { if ($_.Length -gt 300) { $_.Substring(0,300) + ' …[cut]' } else { $_ } }
  exit 1
}
if ($Mode -eq 'Ls') {
  Get-Content $env:ASAR_OUT | ForEach-Object {
    $c = $_ -split "`t"
    if ($c.Count -eq 3) { "{0} {1,9} {2}" -f $c[0], $c[1], $c[2] } else { $_ }
  }
} else {
  Get-Content $env:ASAR_OUT
}
