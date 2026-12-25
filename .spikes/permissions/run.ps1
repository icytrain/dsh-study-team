param([Parameter(Mandatory = $true, Position = 0)][string]$Script)
# Runs one .cjs spike with the running Electron runtime (ELECTRON_RUN_AS_NODE=1, ASAR-aware). Read-only.
$start = [System.Diagnostics.ProcessStartInfo]::new($env:DSH_NODE_EXECUTABLE)
$start.ArgumentList.Add($Script)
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
$stdout -split "`r?`n" | Where-Object { $_ -ne '' }
$stderr.Result -split "`r?`n" | Where-Object { $_ -and $_.Length -lt 400 -and $_ -notmatch 'node_init' } | ForEach-Object { " [stderr] $_" }
if ($process.ExitCode -ne 0) { " [exit code: $($process.ExitCode)]" }
