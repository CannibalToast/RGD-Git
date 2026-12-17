# Standalone rgd-git diagnostic — safe to run even when rgd-git itself is not on
# PATH, which is exactly the situation it diagnoses. Read-only except for one
# harmless `rgd-git version` invocation. Paste into PowerShell or run remote:
#
#   irm https://raw.githubusercontent.com/CannibalToast/RGD-Git/main/doctor.ps1 | iex
#
# No `exit` anywhere: remote execution pipes this into iex, and exit would close
# the user's shell.

$dir = Join-Path $env:LOCALAPPDATA 'rgd-git'
$shimDir = Join-Path $env:LOCALAPPDATA 'rgd-git-bin'
$shim = Join-Path $shimDir 'rgd-git.cmd'
$installLine = 'irm https://raw.githubusercontent.com/CannibalToast/RGD-Git/main/install.ps1 | iex'

# Failures collect in a reference-type list handed to Check: no scope-modifier
# state (unreliable under irm|iex) and no return-value capture (empty output
# would append $null instead of nothing).
$fails = [System.Collections.ArrayList]@()
function Check($list, $step, $ok, $yes, $no, $fix) {
    if ($ok) {
        Write-Host "YES  ${step}: $yes" -ForegroundColor Green
    } else {
        Write-Host "NO   ${step}: $no" -ForegroundColor Red
        if ($fix) { Write-Host "  -> $fix" -ForegroundColor Yellow }
        [void]$list.Add($step)
    }
}

Write-Host '--- rgd-git doctor ---'

# 1. git — the installer requires it and the whole point is git integration.
$gitOk = [bool](Get-Command git -ErrorAction SilentlyContinue)
Check $fails 'git on PATH' $gitOk 'found' 'not found' 'install Git from https://git-scm.com then re-run the installer'

# 2. Install dir and payload flavor.
$dirOk = Test-Path $dir
Check $fails 'install dir exists' $dirOk "$dir" "$dir missing" "re-run the installer: $installLine"

$flavor = $null; $payloadOk = $false; $payloadDetail = 'install dir missing'
if ($dirOk) {
    $js = Join-Path $dir 'rgd-git.js'
    $exe = Join-Path $dir 'rgd-git.exe'
    if (Test-Path $js) {
        $flavor = 'node'
        $payloadOk = $true
        $payloadDetail = 'Node.js source install'
    } elseif (Test-Path $exe) {
        $flavor = 'exe'
        $len = (Get-Item $exe).Length
        $payloadOk = $len -gt 10MB
        $payloadDetail = "standalone exe, $([math]::Round($len/1MB)) MB"
        if (-not $payloadOk) { $payloadDetail += ' — truncated download' }
    } else {
        $payloadDetail = 'neither rgd-git.js nor rgd-git.exe inside — broken install'
    }
}
Check $fails 'payload present' $payloadOk $payloadDetail $payloadDetail "delete $dir and re-run the installer: $installLine"

# 3. Shim file.
$shimOk = Test-Path $shim
Check $fails 'shim exists' $shimOk "$shim" "$shim missing" "re-run the installer: $installLine"

# 4. Persistent user PATH in the registry.
$regPath = (Get-ItemProperty 'HKCU:\Environment' -Name Path -ErrorAction SilentlyContinue).Path
$regOk = $false
if ($regPath) { $regOk = ($regPath -split ';') -contains $shimDir }
$elevated = (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$regFix = "PATH write was blocked or never ran; re-run the installer and watch for red errors — antivirus/IT policy can block HKCU writes"
if ($elevated) { $regFix += '. You are elevated: if you installed as a different admin user, the PATH entry went to that account instead — re-run the installer as your normal user' }
Check $fails 'shim dir in persistent user PATH' $regOk 'registry entry present' 'registry entry missing' $regFix

# 5. This session's PATH — the stale-terminal check.
$sessionOk = ($env:Path -split ';') -contains $shimDir
Check $fails 'this shell sees the shim dir' $sessionOk 'present' 'not in this session' 'nothing is broken — close this window AND your editor, open a brand-new terminal, re-run this doctor'

# 6. Command resolution.
$resolves = [bool](Get-Command rgd-git -ErrorAction SilentlyContinue)
Check $fails 'rgd-git command resolves' $resolves 'found' 'not found' 'fix the failing steps above, then open a new terminal'

# 7. node — only the node-flavor shim depends on it.
if ($flavor -eq 'node') {
    $nodeOk = [bool](Get-Command node -ErrorAction SilentlyContinue)
    Check $fails 'node on PATH (shim needs it)' $nodeOk 'found' 'not found — the shim calls node and will fail with ''node'' is not recognized' 'repair your Node.js install, or delete the install dir and re-run the installer without Node so it fetches the standalone exe'
}

# 8. End-to-end execution: version through the real path users hit.
$version = $null; $execErr = $null
try {
    if ($resolves) {
        $version = (& rgd-git version 2>&1 | Out-String).Trim()
    } elseif ($shimOk) {
        $version = (& $shim version 2>&1 | Out-String).Trim()
    } elseif ($flavor -eq 'node') {
        $version = (& node (Join-Path $dir 'rgd-git.js') version 2>&1 | Out-String).Trim()
    } elseif ($flavor -eq 'exe') {
        $version = (& (Join-Path $dir 'rgd-git.exe') version 2>&1 | Out-String).Trim()
    }
    if ($LASTEXITCODE -ne 0) { $execErr = "exited with code $LASTEXITCODE" }
} catch { $execErr = $_.Exception.Message }
$execOk = $version -match '^\d+\.\d+\.\d+$' -and -not $execErr
$execDetail = if ($execOk) { "version $version" } elseif ($version) { "ran but reported: $version $execErr" } else { "did not run $(if ($execErr) {"— $execErr"})" }
Check $fails 'rgd-git executes' $execOk $execDetail $execDetail 'fix the failing steps above first; if they all pass, re-run the installer'

# 9. The git-side filter chain — PATH-independent, but useless if missing.
if ($gitOk) {
    $missing = @()
    foreach ($key in 'filter.rgd.clean', 'filter.rgd.smudge', 'filter.rgd.process', 'filter.rgd.required') {
        $val = (& git config --global --get $key 2>$null)
        if (-not $val) { $missing += $key }
    }
    $cfgOk = $missing.Count -eq 0
    $cfgDetail = if ($cfgOk) { 'clean/smudge/process/required all set (global)' } else { "missing: $($missing -join ', ')" }
    Check $fails 'git filter config' $cfgOk $cfgDetail $cfgDetail 'once rgd-git runs, execute: rgd-git setup --global'
}

Write-Host '---'
if ($fails.Count -eq 0) {
    Write-Host 'overall: WORKING — if a clone still produces text .rgd files, run rgd-git doctor inside that repo' -ForegroundColor Green
} else {
    Write-Host "overall: broken at: $($fails[0]) — fix the steps in order; the first failure usually causes the rest" -ForegroundColor Red
}
