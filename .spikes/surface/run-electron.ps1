# Runs a JS file with the installed DSH Desktop Electron runtime in Node mode
# (ASAR-aware fs). Usage: pwsh -File run-electron.ps1 <script.cjs> [args...]
param(
  [Parameter(Mandatory = $true)][string]$Script,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$ScriptArgs
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$exe = if ($env:DSH_NODE_EXECUTABLE) { $env:DSH_NODE_EXECUTABLE } else { 'C:\Users\icytr\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe' }
$start = [System.Diagnostics.ProcessStartInfo]::new($exe)
foreach ($argument in @($Script) + $ScriptArgs) { $start.ArgumentList.Add($argument) }
$start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
$start.Environment['ELECTRON_NO_ASAR'] = $null
$start.UseShellExecute = $false
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.StandardOutputEncoding = [System.Text.Encoding]::UTF8
$start.StandardErrorEncoding = [System.Text.Encoding]::UTF8
$process = [System.Diagnostics.Process]::Start($start)
$stderr = $process.StandardError.ReadToEndAsync()
$stdout = $process.StandardOutput.ReadToEnd()
$process.WaitForExit()
[Console]::Out.Write($stdout)
$err = $stderr.Result
if ($err) {
  # Electron prints its whole ASAR bootstrap on uncaught errors; drop that noise line.
  $lines = $err -split "`n" | Where-Object { $_.Length -lt 400 } | Select-Object -First 40
  [Console]::Error.Write(($lines -join "`n"))
}
exit $process.ExitCode
