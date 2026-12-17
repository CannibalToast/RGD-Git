# Installs rgd-git for every repo on this machine. Uses Node.js when present,
# otherwise the prebuilt executable from the latest release. Re-run to update.
#
#   irm https://raw.githubusercontent.com/CannibalToast/RGD-Git/main/install.ps1 | iex
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # the progress bar makes Invoke-WebRequest very slow
$repo = 'https://github.com/CannibalToast/RGD-Git'
$dir = Join-Path $env:LOCALAPPDATA 'rgd-git'
$shimDir = Join-Path $env:LOCALAPPDATA 'rgd-git-bin'
$uaRepoName = 'UltimateApocalypse_THB_test'
$uaAttrLine = '*.rgd -text filter=rgd diff=rgd'

function Stop-Install($why, $fix) { Write-Host "rgd-git install failed: $why`n  -> $fix" -ForegroundColor Red; exit 1 }
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Stop-Install 'git is not installed or not on PATH' 'install Git from https://git-scm.com then re-run' }

# Get-Download <url> <dest> <label>: heartbeat while the file lands so a quiet
# 100 MB fetch never looks stalled. Throws if the file never landed or is
# suspiciously small (a 404 page saved as the binary).
function Get-Download($url, $dest, $label) {
    $wc = New-Object System.Net.WebClient
    $wc.DownloadFileAsync($url, $dest)
    $chars = '-\|/'; $i = 0
    while ($wc.IsBusy) {
        Write-Host "`r$($chars[$i]) $label" -NoNewline
        $i = ($i + 1) % 4; Start-Sleep -Milliseconds 100
    }
    $wc.Dispose()
    Write-Host "`r$(' ' * 50)`r" -NoNewline
    if (-not (Test-Path $dest) -or (Get-Item $dest).Length -lt 10KB) {
        Stop-Install "download did not produce a usable file ($url)" 'check your network, then re-run'
    }
}

# Registry lookup after the pattern used by ToastPRP: ask Windows where the
# game was installed instead of requiring this script to run from that folder.
function Get-RegValue($key, $name) {
    if (-not (Test-Path $key)) { return $null }
    $value = Get-ItemPropertyValue -Path $key -Name $name -ErrorAction SilentlyContinue
    if ($value) { return $value }
    return $null
}

function Find-DawnOfWarDir {
    # Dawn of War Definitive Edition (3556750), then Soulstorm (9450). Steam
    # writes InstallLocation under its uninstall entry; check both registry views.
    $uninstall = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
    foreach ($appid in '3556750', '9450') {
        foreach ($base in $uninstall) {
            $found = Get-RegValue (Join-Path $base "Steam App $appid") 'InstallLocation'
            if ($found -and (Test-Path $found)) { return $found }
        }
    }

    # Secondary Steam libraries live in libraryfolders.vdf, not in the registry.
    $roots = @()
    foreach ($key in 'HKCU:\Software\Valve\Steam', 'HKLM:\SOFTWARE\WOW6432Node\Valve\Steam', 'HKLM:\SOFTWARE\Valve\Steam') {
        foreach ($name in 'SteamPath', 'InstallPath') {
            $root = Get-RegValue $key $name
            if ($root -and (Test-Path $root) -and ($roots -notcontains $root)) { $roots += $root }
        }
    }
    foreach ($envName in 'ProgramFiles(x86)', 'ProgramFiles') {
        $base = [Environment]::GetEnvironmentVariable($envName)
        if ($base) {
            $root = Join-Path $base 'Steam'
            if ((Test-Path $root) -and ($roots -notcontains $root)) { $roots += $root }
        }
    }
    foreach ($root in $roots) {
        $libs = @($root)
        foreach ($rel in 'steamapps\libraryfolders.vdf', 'config\libraryfolders.vdf') {
            $vdf = Join-Path $root $rel
            if (Test-Path $vdf) {
                $text = Get-Content $vdf -Raw -ErrorAction SilentlyContinue
                if ($text) {
                    foreach ($match in [regex]::Matches($text, '"(?:path|\d+)"\s+"([^"]+)"')) {
                        $lib = $match.Groups[1].Value -replace '\\\\', '\'
                        if ((Test-Path $lib) -and ($libs -notcontains $lib)) { $libs += $lib }
                    }
                }
            }
        }
        foreach ($lib in $libs) {
            $common = Join-Path $lib 'steamapps\common'
            foreach ($name in 'Dawn of War Definitive Edition', 'Dawn of War Soulstorm') {
                $found = Join-Path $common $name
                if (Test-Path $found) { return $found }
            }
        }
    }

    # GOG records each installed game in its own subkey; the one with the GOG
    # executable in its path is the Dawn of War install.
    foreach ($root in 'HKLM:\SOFTWARE\WOW6432Node\GOG.com\Games', 'HKLM:\SOFTWARE\GOG.com\Games') {
        if (Test-Path $root) {
            foreach ($sub in (Get-ChildItem $root -ErrorAction SilentlyContinue)) {
                $found = Get-RegValue $sub.PSPath 'path'
                if ($found -and (Test-Path (Join-Path $found 'W40k_gog.exe'))) { return $found }
            }
        }
    }

    # A manually installed GOG copy may not be in the registry; scan the usual roots.
    $gogRoots = @()
    foreach ($envName in 'ProgramFiles(x86)', 'ProgramFiles') {
        $base = [Environment]::GetEnvironmentVariable($envName)
        if ($base) { $gogRoots += Join-Path $base 'GOG Galaxy\Games' }
    }
    $gogRoots += Join-Path $env:SystemDrive 'GOG Games'
    foreach ($root in $gogRoots) {
        foreach ($dir in (Get-ChildItem $root -Directory -ErrorAction SilentlyContinue)) {
            if (Test-Path (Join-Path $dir.FullName 'W40k_gog.exe')) { return $dir.FullName }
        }
    }
    return $null
}

function Set-UaGitAttributes($repoDir) {
    $attrs = Join-Path $repoDir '.gitattributes'
    $lines = @()
    if (Test-Path $attrs) { $lines = @(Get-Content $attrs -ErrorAction Stop) }
    $out = @()
    $written = $false
    foreach ($line in $lines) {
        if ($line -match '^\s*\*\.rgd(\s|$)') {
            if (-not $written) {
                $out += $uaAttrLine
                $written = $true
            }
        } else {
            $out += $line
        }
    }
    if (-not $written) { $out += $uaAttrLine }
    $encoding = New-Object System.Text.UTF8Encoding -ArgumentList $false
    [IO.File]::WriteAllText($attrs, ($out -join "`r`n") + "`r`n", $encoding)
}

function Send-EnvironmentChange {
    try {
        if (-not ('Win32.NativeMethods' -as [type])) {
            Add-Type -Namespace Win32 -Name NativeMethods -MemberDefinition @"
[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
public static extern IntPtr SendMessageTimeout(
    IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam,
    uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
"@
        }
        $result = [UIntPtr]::Zero
        [Win32.NativeMethods]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref]$result) | Out-Null
    } catch { }
}

function Add-ToUserPath($pathToAdd) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    $userPath = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $parts = @()
    if ($userPath) { $parts = $userPath -split ';' | Where-Object { $_ } }
    if ($parts -notcontains $pathToAdd) {
        $newPath = $pathToAdd
        if ($userPath) { $newPath = "$userPath;$pathToAdd" }
        $key.SetValue('Path', $newPath, [Microsoft.Win32.RegistryValueKind]::ExpandString)
        $key.Close()
        Send-EnvironmentChange
    } else {
        $key.Close()
    }
    if (($env:Path -split ';') -notcontains $pathToAdd) { $env:Path = "$env:Path;$pathToAdd" }
}

function Install-RgdShim($target) {
    New-Item -ItemType Directory -Force $shimDir | Out-Null
    $shim = Join-Path $shimDir 'rgd-git.cmd'
    [IO.File]::WriteAllText($shim, "@echo off`r`n$target`r`n", [System.Text.Encoding]::ASCII)
    Add-ToUserPath $shimDir
}

try {
    if (Get-Command node -ErrorAction SilentlyContinue) {
        # ponytail: tracks main; pin to a release tag if the text format ever changes.
        $tmp = Join-Path ([IO.Path]::GetTempPath()) "rgd-git-$([guid]::NewGuid())"
        New-Item -ItemType Directory -Force $tmp | Out-Null
        Get-Download "$repo/archive/refs/heads/main.zip" "$tmp\src.zip" 'downloading rgd-git'
        Write-Host 'extracting...'
        Expand-Archive "$tmp\src.zip" $tmp -ErrorAction Stop
        if (Test-Path $dir) { Remove-Item $dir -Recurse -Force }
        Move-Item (Get-ChildItem $tmp -Directory | Select-Object -First 1).FullName $dir -ErrorAction Stop
        Remove-Item $tmp -Recurse -Force

        # Run setup from the install dir, never the caller's cwd: install.ps1 is
        # meant to work from any folder and must not edit an unrelated repository.
        Push-Location $dir
        try { & node "$dir\rgd-git.js" setup --global } finally { Pop-Location }
        if ($LASTEXITCODE) { Stop-Install "setup failed (exit $LASTEXITCODE)" "run: node `"$dir\rgd-git.js`" doctor — it prints the broken link and the fix" }
        Install-RgdShim 'node "%~dp0..\rgd-git\rgd-git.js" %*'
        $upd = "rgd-git update"
    } else {
        Write-Host 'Node.js not found; downloading the standalone rgd-git executable...'
        New-Item -ItemType Directory -Force $dir | Out-Null
        Get-Download "$repo/releases/latest/download/rgd-git-windows-x64.exe" "$dir\rgd-git.exe" 'downloading rgd-git (~100 MB)'
        Push-Location $dir
        try { & "$dir\rgd-git.exe" setup --global } finally { Pop-Location }
        if ($LASTEXITCODE) { Stop-Install "setup failed (exit $LASTEXITCODE)" "run: `"$dir\rgd-git.exe`" doctor — it prints the broken link and the fix" }
        Install-RgdShim '"%~dp0..\rgd-git\rgd-git.exe" %*'
        $upd = 'rgd-git update'
    }
} catch {
    Stop-Install "$($_.Exception.Message)" 're-run this script; if it persists, open an issue at https://github.com/CannibalToast/RGD-Git/issues'
}

# UA uses the normal text-blob mode so GitHub history stays readable; rgd-git
# converts clones and checkouts back to byte-identical binaries on this machine.
$gameDir = Find-DawnOfWarDir
if ($gameDir) {
    $uaRepo = Join-Path $gameDir $uaRepoName
    if (Test-Path (Join-Path $uaRepo '.git')) {
        try {
            Set-UaGitAttributes $uaRepo
            Write-Host "UA .gitattributes updated in $uaRepo"
            Write-Host "If binary .rgd blobs already exist, convert only the affected paths once: git add --renormalize <file.rgd> ; git commit -m 'Store .rgd files as text via rgd-git'"
            Write-Host "Use 'git add --renormalize .' only as the catch-all; it does not rewrite history or files on disk."
        } catch {
            Stop-Install "could not update UA .gitattributes ($($_.Exception.Message))" "close anything using $uaRepo, check its permissions, then re-run"
        }
    } else {
        Write-Host "Dawn of War found at $gameDir, but no UA clone at $uaRepo — skipping .gitattributes"
    }
} else {
    Write-Host 'Dawn of War install not found in the registry or Steam libraries — skipping UA .gitattributes'
}

Write-Host "rgd-git installed — every repo on this machine is set up. Open a new terminal, then update later: $upd"
