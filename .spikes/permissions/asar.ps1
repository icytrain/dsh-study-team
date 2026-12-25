# Runs asar.cjs with the running Electron runtime (ASAR-aware fs reads). Read-only.
# Usage: .\asar.ps1 ls <dir> | .\asar.ps1 grep <regex> <maxLines> <root>... | .\asar.ps1 cat <file> [from] [to]
param(
  [Parameter(Mandatory = $true, Position = 0)][string]$Mode,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)
if (-not $env:DSH_NODE_EXECUTABLE -or -not $env:DSH_INSTALL_DIR) {
  Write-Error 'DSH_NODE_EXECUTABLE / DSH_INSTALL_DIR are not set; this helper must run inside the DSH session shell.'
  exit 2
}
$start = [System.Diagnostics.ProcessStartInfo]::new($env:DSH_NODE_EXECUTABLE)
foreach ($argument in @("$PSScriptRoot\asar.cjs", $Mode) + $Rest) { $start.ArgumentList.Add($argument) }
$start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
$start.UseShellExecute = $false
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.StandardOutputEncoding = [System.Text.Encoding]::UTF8
$start.StandardErrorEncoding = [System.Text.Encoding]::UTF8
$process = [System.Diagnostics.Process]::Start($start)
$stderr = $process.StandardError.ReadToEndAsync()
$stdout = $process.StandardOutput.ReadToEnd()
$process.WaitForExit()
# Emit through the pipeline so callers can filter with Select-Object / Select-String.
$stdout -split "`r?`n" | Where-Object { $_ -ne '' -or $true } | ForEach-Object { $_ }
if ($stderr.Result) { $stderr.Result -split "`r?`n" | Where-Object { $_ } | ForEach-Object { " [stderr] $_" } }
if ($process.ExitCode -ne 0) { " [exit code: $($process.ExitCode)]" }
