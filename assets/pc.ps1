# pc.ps1 - hardware actions for the QQ assistant.
# ASCII only on purpose: Windows PowerShell 5.1 reads BOM-less scripts as ANSI.
# Every action prints one line of JSON so bot.py can parse it safely.

param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('info', 'shot', 'media', 'app', 'power', 'input', 'cursor', 'run', 'windows')]
    [string]$Action,

    [string]$Arg = '',
    [string]$ArgFile = '',
    [int]$Delay = 0,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

# Force UTF-8 stdout. When this script runs under CREATE_NO_WINDOW (bot.py calls
# it that way) there is no console, so PowerShell falls back to the OEM code page
# (936 on a Chinese system) and every Chinese character comes back as mojibake.
# That broke open_app: the label arrived as garbage, so the model could not tell
# whether the window had actually opened and kept asking the user.
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
}
catch { }

function Emit($obj) {
    $obj | ConvertTo-Json -Compress -Depth 6
    exit 0
}

function Fail($msg) {
    @{ ok = $false; msg = $msg } | ConvertTo-Json -Compress
    exit 1
}

# Processes that count as "an app window showed up".
$script:AppProcPattern = '^(Notepad|CalculatorApp|Calculator|Paint|SystemSettings|WinStore|Photos|Camera|Clock|VoiceRecorder|Music|Video|mspaint|WINWORD|EXCEL|POWERPNT|notepad\+\+|devenv|idea64|pycharm64)$'

# Is THIS specific app already running? Used only on the failure path, to tell
# "activation just focused an existing window" (success) from "nothing happened".
# It must look at the target app, not at "any app process" - otherwise having
# Notepad open would make every failed Calculator launch look like a success.
function Test-AppRunning {
    param([string]$Kind, [string]$Value)

    if ($Kind -eq 'exe') {
        $name = [System.IO.Path]::GetFileNameWithoutExtension($Value)
        if (-not $name) { return $false }
        return @(Get-Process -Name $name -ErrorAction SilentlyContinue).Count -gt 0
    }

    if ($Kind -eq 'startapp') {
        $family = ($Value -split '!')[0]
        # Try the installed-package lookup first; fall back to matching the
        # process path when Get-AppxPackage is unavailable (sandboxed/service
        # contexts return nothing, which used to make this always return false).
        $loc = ''
        try {
            $pkg = @(Get-AppxPackage -ErrorAction SilentlyContinue |
                Where-Object { $_.PackageFamilyName -eq $family }) | Select-Object -First 1
            if ($pkg) { $loc = [string]$pkg.InstallLocation }
        }
        catch { }

        # The package family name contains the package name, e.g.
        #   Microsoft.WindowsNotepad_8wekyb3d8bbwe  ->  Microsoft.WindowsNotepad
        $pkgName = ($family -split '_')[0]
        foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) {
            try {
                if (-not $p.Path) { continue }
                $path = [string]$p.Path
                if ($loc -and $path.StartsWith($loc, [StringComparison]::OrdinalIgnoreCase)) {
                    return $true
                }
                if ($pkgName -and $path -like "*\$pkgName`_*") {
                    return $true
                }
            }
            catch { }
        }
        return $false
    }

    return $false
}

# Returns true when the TARGET app really came up.
# UWP activation is asynchronous and reports success even when it fails, so the
# only reliable signal is "is the target app running now".
# Deliberately NOT "any new window appeared": powershell.exe itself is a new
# process with a window, so that test always passed and reported success for
# launches that had actually failed.
function Test-AppStarted {
    param([string]$Kind, [string]$Value, [datetime]$Since)

    # 1) The app is running and started after we asked for it.
    if ($Kind -eq 'exe') {
        $name = [System.IO.Path]::GetFileNameWithoutExtension($Value)
        if ($name) {
            foreach ($p in @(Get-Process -Name $name -ErrorAction SilentlyContinue)) {
                try {
                    if ($p.StartTime -ge $Since) { return $true }
                }
                catch { }
            }
        }
        return $false
    }

    if ($Kind -eq 'startapp') {
        $family = ($Value -split '!')[0]
        $loc = ''
        try {
            $pkg = @(Get-AppxPackage -ErrorAction SilentlyContinue |
                Where-Object { $_.PackageFamilyName -eq $family }) | Select-Object -First 1
            if ($pkg) { $loc = [string]$pkg.InstallLocation }
        }
        catch { }
        $pkgName = ($family -split '_')[0]
        foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) {
            try {
                if (-not $p.Path) { continue }
                $path = [string]$p.Path
                $mine = $false
                if ($loc -and $path.StartsWith($loc, [StringComparison]::OrdinalIgnoreCase)) {
                    $mine = $true
                }
                elseif ($pkgName -and $path -like "*\$pkgName`_*") {
                    $mine = $true
                }
                if (-not $mine) { continue }
                if ($p.StartTime -ge $Since) { return $true }
            }
            catch { }
        }
        return $false
    }

    return $false
}

# Resolve an app name to something launchable.
# Order matters: Start menu covers both Win32 shortcuts and UWP (and understands
# Chinese names), then App Paths / PATH / a few hard-coded install locations.
function Find-Target([string]$name) {
    $n = $name.Trim()
    if (-not $n) { return $null }

    $apps = $null
    try { $apps = @(Get-StartApps -ErrorAction Stop) } catch { $apps = $null }

    if ($apps -and $apps.Count -gt 0) {
        $hit = $apps | Where-Object { $_.Name -eq $n } | Select-Object -First 1
        if ($null -eq $hit) {
            $hit = $apps | Where-Object { $_.AppID -eq $n } | Select-Object -First 1
        }
        if ($null -eq $hit) {
            $hit = $apps | Where-Object { $_.Name -like "*$n*" } | Select-Object -First 1
        }
        if ($null -ne $hit) {
            $id = [string]$hit.AppID
            # Get-StartApps returns four shapes:
            #   1. C:\path\app.exe           -> plain exe, launch it directly
            #   2. {GUID}\relative\path.exe  -> expand against the known roots
            #   3. Family_publisher!AppId    -> real UWP, needs shell:AppsFolder
            #   4. app.motrix.native / QQ    -> an app alias, also shell:AppsFolder
            # Shape 1 used to be mislabelled as startapp, which produced
            # "shell:AppsFolder\C:\..." (invalid). Activation failed, then the
            # packaged-exe fallback started a second window. That was the bug
            # behind "opens two windows".
            if ($id -match '^[A-Za-z]:\\' -or $id -match '^\\\\') {
                if (Test-Path -LiteralPath $id) {
                    return @{ kind = 'exe'; value = [string]$id; label = [string]$hit.Name }
                }
            }
            if ($id -match '^\{[0-9A-Fa-f-]+\}\\(.+)$') {
                $rel = $matches[1]
                $roots = @(
                    $env:ProgramFiles,
                    ${env:ProgramFiles(x86)},
                    $env:SystemRoot,
                    "$env:SystemRoot\System32",
                    $env:LOCALAPPDATA,
                    $env:APPDATA
                )
                foreach ($r in $roots) {
                    if (-not $r) { continue }
                    $p = Join-Path $r $rel
                    if (Test-Path -LiteralPath $p) {
                        return @{ kind = 'exe'; value = [string]$p; label = [string]$hit.Name }
                    }
                }
            }
            return @{ kind = 'startapp'; value = $id; label = [string]$hit.Name }
        }
    }

    # Desktop shortcuts. Get-StartApps misses a lot of installed games and
    # portable apps (yuzu, P5R, ...) that only exist as a .lnk on the desktop,
    # so look there before giving up.
    $deskDirs = @(
        (Join-Path $env:USERPROFILE 'Desktop'),
        (Join-Path $env:PUBLIC 'Desktop'),
        (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
        (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs')
    )
    foreach ($d in $deskDirs) {
        if (-not $d -or -not (Test-Path -LiteralPath $d)) { continue }
        $lnk = Get-ChildItem -LiteralPath $d -Filter '*.lnk' -ErrorAction SilentlyContinue |
            Where-Object { $_.BaseName -eq $n } | Select-Object -First 1
        if ($null -eq $lnk) {
            $lnk = Get-ChildItem -LiteralPath $d -Filter '*.lnk' -ErrorAction SilentlyContinue |
                Where-Object { $_.BaseName -like "*$n*" } | Select-Object -First 1
        }
        if ($null -eq $lnk) { continue }
        try {
            $sh = New-Object -ComObject WScript.Shell
            $sc = $sh.CreateShortcut($lnk.FullName)
            $t = [string]$sc.TargetPath
            if ($t -and (Test-Path -LiteralPath $t)) {
                return @{ kind = 'exe'; value = $t; label = $lnk.BaseName; args = [string]$sc.Arguments }
            }
        }
        catch { }
    }

    $exeName = if ($n -match '\.exe$') { $n } else { "$n.exe" }
    foreach ($hive in @('HKLM:', 'HKCU:')) {
        $key = "$hive\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$exeName"
        try {
            if (Test-Path -Path $key) {
                $exe = (Get-ItemProperty -Path $key).'(default)'
                if ($exe -and (Test-Path -LiteralPath $exe)) {
                    return @{ kind = 'exe'; value = [string]$exe; label = $n }
                }
            }
        }
        catch { }
    }

    $cmd = Get-Command $n -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $cmd) {
        return @{ kind = 'exe'; value = [string]$cmd.Source; label = $n }
    }

    # Last resort: where the common ones actually live on Windows 11
    $known = @{
        'wechat' = "$env:ProgramFiles\Tencent\Weixin\Weixin.exe"
        'weixin' = "$env:ProgramFiles\Tencent\Weixin\Weixin.exe"
        'qq'     = "$env:ProgramFiles\Tencent\QQNT\QQ.exe"
        'edge'   = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
        'chrome' = "$env:ProgramFiles\Google\Chrome\Application\chrome.exe"
    }
    $key = $n.ToLower()
    if ($known.ContainsKey($key)) {
        $p = $known[$key]
        if (Test-Path -LiteralPath $p) {
            return @{ kind = 'exe'; value = [string]$p; label = $n }
        }
    }

    return $null
}

try {

    if ($Action -eq 'info') {
        # WMI first (accurate), .NET fallback (works when WMI is locked down)
        $info = @{ ok = $true; computer = [string]$env:COMPUTERNAME; battery = $null }
        $cpuName = ''
        $load = $null

        $os = $null
        try { $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop } catch { }

        $cpu = @()
        try { $cpu = @(Get-CimInstance -ClassName Win32_Processor -ErrorAction Stop) } catch { }
        if ($cpu.Count -gt 0) {
            $cpuName = [string]$cpu[0].Name
            $avg = ($cpu | Measure-Object -Property LoadPercentage -Average).Average
            if ($null -ne $avg) { $load = [math]::Round($avg, 0) }
        }
        if ($null -eq $load) {
            try {
                $v = (Get-Counter '\Processor(_Total)\% Processor Time' -SampleInterval 1 -MaxSamples 1 -ErrorAction Stop).CounterSamples.CookedValue
                $load = [math]::Round($v, 0)
            }
            catch { $load = -1 }
        }

        if ($os) {
            $info.mem_total = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1)
            $info.mem_free = [math]::Round($os.FreePhysicalMemory / 1MB, 1)
            $info.os = [string]$os.Caption
            if ($os.LastBootUpTime) {
                $info.uptime_h = [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalHours, 1)
            }
            $bat = Get-CimInstance -ClassName Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($null -ne $bat) {
                $info.battery = @{ percent = [int]$bat.EstimatedChargeRemaining; status = [int]$bat.BatteryStatus }
            }
            $disks = @()
            foreach ($d in @(Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction SilentlyContinue)) {
                $disks += @{
                    name     = [string]$d.DeviceID
                    total_gb = [math]::Round($d.Size / 1GB, 1)
                    free_gb  = [math]::Round($d.FreeSpace / 1GB, 1)
                }
            }
            $info.disks = $disks
        }

        if (-not $info.ContainsKey('mem_total')) {
            Add-Type -AssemblyName Microsoft.VisualBasic
            $ci = New-Object Microsoft.VisualBasic.Devices.ComputerInfo
            $info.mem_total = [math]::Round($ci.TotalPhysicalMemory / 1GB, 1)
            $info.mem_free = [math]::Round($ci.AvailablePhysicalMemory / 1GB, 1)
            $info.os = [Environment]::OSVersion.VersionString
            $info.uptime_h = [math]::Round([Environment]::TickCount / 3600000.0, 1)
            if ($info.uptime_h -lt 0) { $info.uptime_h = 0 }
        }

        if (-not $info.ContainsKey('disks')) {
            $disks = @()
            foreach ($d in [System.IO.DriveInfo]::GetDrives()) {
                if ($d.DriveType -eq 'Fixed' -and $d.IsReady) {
                    $disks += @{
                        name     = $d.Name.TrimEnd('\')
                        total_gb = [math]::Round($d.TotalSize / 1GB, 1)
                        free_gb  = [math]::Round($d.AvailableFreeSpace / 1GB, 1)
                    }
                }
            }
            $info.disks = $disks
        }

        if ($null -eq $info.battery) {
            Add-Type -AssemblyName System.Windows.Forms
            $p = [System.Windows.Forms.SystemInformation]::PowerStatus
            $pct = [int]$p.BatteryLifePercent
            $ac = [string]$p.PowerLineStatus
            # PowerStatus often reports 1% when it has no real reading; only trust
            # it when the number looks plausible or the machine is on battery.
            if ($p.BatteryChargeStatus -ne 'NoSystemBattery' -and $pct -le 100 -and ($pct -ge 5 -or $ac -eq 'Offline')) {
                $info.battery = @{ percent = $pct; status = -1; ac = $ac }
            }
        }

        $info.cpu_name = $cpuName
        $info.cpu_load = $load
        Emit $info
    }

    elseif ($Action -eq 'shot') {
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -AssemblyName System.Drawing

        Add-Type -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
'@ -Name 'DpiHelper' -Namespace 'Native'

        [void][Native.DpiHelper]::SetProcessDPIAware()

        $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
        if ($DryRun) {
            Emit @{ ok = $true; dry = $true; width = $b.Width; height = $b.Height }
        }
        if (-not $Arg) { Fail 'shot needs -Arg <output path>' }

        $bmp = [System.Drawing.Bitmap]::new([int]$b.Width, [int]$b.Height)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        try {
            $g.CopyFromScreen([int]$b.X, [int]$b.Y, 0, 0, $bmp.Size)
        }
        finally {
            $g.Dispose()
        }

        $enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() |
            Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
        if ($null -eq $enc) {
            $bmp.Save($Arg, [System.Drawing.Imaging.ImageFormat]::Png)
        }
        else {
            $ps = [System.Drawing.Imaging.EncoderParameters]::new(1)
            $ps.Param[0] = [System.Drawing.Imaging.EncoderParameter]::new(
                [System.Drawing.Imaging.Encoder]::Quality, [long]80)
            $bmp.Save($Arg, $enc, $ps)
        }
        $bmp.Dispose()

        $size = (Get-Item -LiteralPath $Arg).Length
        Emit @{ ok = $true; path = $Arg; width = $b.Width; height = $b.Height; bytes = $size }
    }

    elseif ($Action -eq 'media') {
        $keys = @{
            up = 0xAF; down = 0xAE; mute = 0xAD
            play = 0xB3; next = 0xB0; prev = 0xB1; stop = 0xB2
        }
        $key = $Arg.ToLower()
        if (-not $keys.ContainsKey($key)) { Fail "unknown media action: $Arg" }

        $code = [byte]$keys[$key]
        $times = 1
        if ($key -eq 'up' -or $key -eq 'down') { $times = 5 }  # one keypress is 2%

        if ($DryRun) {
            Emit @{ ok = $true; dry = $true; key = $code; times = $times }
        }

        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MediaKey {
    [DllImport("user32.dll")]
    public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, IntPtr dwExtraInfo);
    public static void Press(byte vk) {
        keybd_event(vk, 0, 0, IntPtr.Zero);
        keybd_event(vk, 0, 2, IntPtr.Zero);
    }
}
'@
        for ($i = 0; $i -lt $times; $i++) {
            [MediaKey]::Press($code)
            Start-Sleep -Milliseconds 45
        }
        Emit @{ ok = $true; action = $key; times = $times }
    }

    elseif ($Action -eq 'app') {
        if (-not $Arg) { Fail 'app needs -Arg <name>' }

        # URL: hand it to the default browser
        if ($Arg -match '^(https?://)') {
            if ($DryRun) { Emit @{ ok = $true; dry = $true; kind = 'url'; target = $Arg } }
            Start-Process $Arg
            Emit @{ ok = $true; kind = 'url'; target = $Arg }
        }

        # protocol handlers such as ms-settings:
        if ($Arg -match '^[a-z][a-z0-9+.-]*:') {
            if ($DryRun) { Emit @{ ok = $true; dry = $true; kind = 'protocol'; target = $Arg } }
            Start-Process $Arg
            Emit @{ ok = $true; kind = 'protocol'; target = $Arg }
        }

        # Find-Target may emit stray pipeline output; take the last hashtable it returned.
        $raw = @(Find-Target $Arg)
        $found = $raw | Where-Object { $_ -is [hashtable] } | Select-Object -Last 1
        if ($null -eq $found -and (Test-Path -LiteralPath $Arg)) {
            # A path was given directly: open the file, or browse the folder
            $found = @{ kind = 'exe'; value = (Resolve-Path -LiteralPath $Arg).Path; label = (Split-Path -Leaf $Arg) }
        }
        $foundKind = if ($found) { [string]$found['kind'] } else { '' }
        $foundValue = if ($found) { [string]$found['value'] } else { '' }
        $foundLabel = if ($found) { [string]$found['label'] } else { '' }
        if ($null -eq $found) {
            $near = @()
            try {
                $near = @(Get-StartApps |
                    Where-Object { $_.Name -like "*$Arg*" } |
                    Select-Object -First 5 -ExpandProperty Name)
            }
            catch { }
            @{ ok = $false; msg = "not found: $Arg"; near = $near } | ConvertTo-Json -Compress
            exit 1
        }

        if ($DryRun) {
            Emit @{ ok = $true; dry = $true; kind = $foundKind; target = $foundValue; label = $foundLabel }
        }

        try {
            if ($foundKind -eq 'startapp') {
                # UWP apps can only be activated through the shell namespace.
                $appId = [string]$found['value']
                $appUri = "shell:AppsFolder\" + $appId
                if (-not $appId) {
                    @{ ok = $false; msg = "bad uri"; value = "$appId" } | ConvertTo-Json -Compress
                    exit 1
                }

                # Check "already running" BEFORE trying to launch.
                # Launching an app that is already open is a no-op (the shell just
                # focuses it), so no new process appears and the old code reported
                # a failure. Worse, the explorer.exe fallback can restart the shell
                # and take existing windows with it. So: if it is already up, just
                # report that instead of launching anything.
                $startTs = (Get-Date).AddSeconds(-1)
                $started = $false
                $why = ''
                $wasRunning = Test-AppRunning -Kind $foundKind -Value $foundValue
                if ($wasRunning) {
                    try { Start-Process -FilePath $appUri } catch { }
                    Emit @{ ok = $true; kind = $foundKind; target = $foundValue; label = $foundLabel; reused = $true }
                }

                # Only ONE activation attempt. The previous chain (shell, then
                # explorer, then the packaged exe) could start the app twice:
                # the first call often succeeded but the "did it start" check
                # missed it, so the fallback launched a second window.
                try {
                    Start-Process -FilePath $appUri
                }
                catch { $why = $_.Exception.Message }

                # Give activation time, then verify. Poll instead of one shot.
                for ($i = 0; $i -lt 8; $i++) {
                    Start-Sleep -Milliseconds 400
                    if (Test-AppStarted -Kind $foundKind -Value $foundValue -Since $startTs) {
                        $started = $true
                        break
                    }
                }

                if (-not $started) {
                    # Activation may still be in flight; if the app is up now,
                    # that is a success (just a slow one), not a second launch.
                    Start-Sleep -Milliseconds 800
                    if (Test-AppRunning -Kind $foundKind -Value $foundValue) {
                        $started = $true
                    }
                }

                if (-not $started) {
                    # Activation failed and the app is not running. Report why.
                    # (If it had been running we already returned above.)
                    $elevated = $false
                    try {
                        $id = [Security.Principal.WindowsIdentity]::GetCurrent()
                        $elevated = (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole(
                            [Security.Principal.WindowsBuiltInRole]::Administrator)
                    }
                    catch { }
                    $hint = if ($elevated) { 'elevated' } else { 'blocked' }
                    @{ ok = $false; msg = "launch failed: $($foundLabel)"; hint = $hint; detail = $why } |
                        ConvertTo-Json -Compress
                    exit 1
                }

                # Success. Must emit, otherwise the caller sees empty stdout and
                # treats a perfectly good launch as "app not found".
                Emit @{
                    ok = $true; kind = $foundKind; target = $foundValue
                    label = $foundLabel; reused = $false
                }
            }
            else {
                # Win32 path. Check the target process, not "any new window"
                # (powershell itself would match and always look successful).
                # Also: do NOT launch twice. The old flow tried the shell
                # activation, then fell back to the packaged exe, which for a
                # path-shaped AppID started the app a second time.
                $startTs = (Get-Date).AddSeconds(-1)
                $launchErr = ''
                $wasRunning = Test-AppRunning -Kind $foundKind -Value $foundValue
                try {
                    if ($found.ContainsKey('args') -and $found['args']) {
                        Start-Process -FilePath $foundValue -ArgumentList $found['args']
                    }
                    else {
                        Start-Process -FilePath $foundValue
                    }
                }
                catch {
                    $launchErr = $_.Exception.Message
                }
                if ($launchErr) {
                    @{ ok = $false; msg = "launch failed: $launchErr"; hint = 'blocked'; label = $foundLabel } |
                        ConvertTo-Json -Compress
                    exit 1
                }

                Start-Sleep -Milliseconds 800
                $appeared = Test-AppStarted -Kind $foundKind -Value $foundValue -Since $startTs
                $reused = $false
                if (-not $appeared) {
                    $reused = $wasRunning -or (Test-AppRunning -Kind $foundKind -Value $foundValue)
                }
                if (-not $appeared -and -not $reused) {
                    # Start-Process said OK but nothing is running: real failure.
                    @{ ok = $false; msg = "launch failed: $($foundLabel)"; hint = 'blocked'; label = $foundLabel } |
                        ConvertTo-Json -Compress
                    exit 1
                }
                Emit @{
                    ok = $true; kind = $foundKind; target = $foundValue
                    label = $foundLabel; reused = $reused
                }
            }
        }
        catch {
            Fail "launch failed: $($_.Exception.Message)"
        }
    }

    elseif ($Action -eq 'power') {
        $what = $Arg.ToLower()
        if ($DryRun) { Emit @{ ok = $true; dry = $true; action = $what; delay = $Delay } }

        switch ($what) {
            'lock' {
                rundll32.exe user32.dll,LockWorkStation
                Emit @{ ok = $true; action = 'lock' }
            }
            'shutdown' {
                shutdown.exe /s /t $Delay | Out-Null
                Emit @{ ok = $true; action = 'shutdown'; delay = $Delay }
            }
            'restart' {
                shutdown.exe /r /t $Delay | Out-Null
                Emit @{ ok = $true; action = 'restart'; delay = $Delay }
            }
            'sleep' {
                rundll32.exe powrprof.dll,SetSuspendState 0,1,0
                Emit @{ ok = $true; action = 'sleep' }
            }
            'cancel' {
                shutdown.exe /a | Out-Null
                Emit @{ ok = $true; action = 'cancel' }
            }
            default { Fail "unknown power action: $Arg" }
        }
    }

    elseif ($Action -eq 'run') {
        # Only used inside an already-elevated process; commands are forwarded from elevated.ps1
        if (-not $Arg) { Fail 'run needs -Arg <command>' }
        if ($DryRun) { Emit @{ ok = $true; dry = $true; command = $Arg } }
        $out = & powershell -NoProfile -ExecutionPolicy Bypass -Command $Arg 2>&1 | Out-String
        Emit @{ ok = $true; output = $out.Trim() }
    }

    elseif ($Action -eq 'cursor') {
        Add-Type -AssemblyName System.Windows.Forms
        $pos = [System.Windows.Forms.Cursor]::Position
        $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
        Emit @{
            ok     = $true
            x      = $pos.X
            y      = $pos.Y
            screen = @{ width = $screen.Width; height = $screen.Height; x = $screen.X; y = $screen.Y }
        }
    }

    elseif ($Action -eq 'windows') {
        # List windows that are actually on screen, so the bot can tell whether
        # something is open (and whether it closed) without asking the user.
        # Only top-level, visible, titled windows: every UWP helper process has
        # hidden windows that would drown the list.
        # Overlay / IME / shell helpers are filtered out - they are always
        # there and saying "NVIDIA Overlay is open" is just noise.
        $skip = @(
            'TextInputHost', 'NVIDIA Overlay', 'NVIDIA Share', 'ShellExperienceHost',
            'SearchHost', 'StartMenuExperienceHost', 'ApplicationFrameHost',
            'explorer', 'LockApp', 'SystemSettings', 'Windows.UI.Core.CoreWindow'
        )
        $list = @()
        try {
            $procs = Get-Process -ErrorAction SilentlyContinue | Where-Object {
                $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -and
                $skip -notcontains $_.ProcessName
            }
            foreach ($p in $procs) {
                $t = [string]$p.MainWindowTitle
                if ($t.Length -gt 80) { $t = $t.Substring(0, 80) }
                $list += @{
                    title = $t
                    proc  = [string]$p.ProcessName
                    pid   = [int]$p.Id
                }
            }
        }
        catch { }
        Emit @{ ok = $true; count = $list.Count; windows = $list }
    }

    elseif ($Action -eq 'input') {
        # Arg is a JSON command (or -ArgFile <path> when quoting is awkward):
        #   {"op":"move","x":100,"y":200}
        #   move x y | click [button] [x y] | dblclick | down/up | drag x1 y1 x2 y2
        #   type "text" | key "enter" | scroll n | wait ms
        if ($ArgFile) {
            if (-not (Test-Path -LiteralPath $ArgFile)) { Fail "arg file not found: $ArgFile" }
            $Arg = Get-Content -LiteralPath $ArgFile -Raw -Encoding UTF8
        }
        if (-not $Arg) { Fail 'input needs -Arg <json> or -ArgFile <path>' }
        $cmd = $null
        try { $cmd = $Arg | ConvertFrom-Json } catch { Fail 'input arg is not valid JSON' }

        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MouseKey {
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, UIntPtr e);
    [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    public const uint LEFTDOWN = 0x0002, LEFTUP = 0x0004, RIGHTDOWN = 0x0008, RIGHTUP = 0x0010;
    public const uint MIDDLEDOWN = 0x0020, MIDDLEUP = 0x0040, WHEEL = 0x0800;
    public static void Click(string btn) {
        uint d = btn == "right" ? RIGHTDOWN : (btn == "middle" ? MIDDLEDOWN : LEFTDOWN);
        uint u = btn == "right" ? RIGHTUP : (btn == "middle" ? MIDDLEUP : LEFTUP);
        mouse_event(d, 0, 0, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(30);
        mouse_event(u, 0, 0, 0, UIntPtr.Zero);
    }
    public static void Down(string btn) {
        mouse_event(btn == "right" ? RIGHTDOWN : LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    }
    public static void Up(string btn) {
        mouse_event(btn == "right" ? RIGHTUP : LEFTUP, 0, 0, 0, UIntPtr.Zero);
    }
    public static void Wheel(int delta) {
        mouse_event(WHEEL, 0, 0, delta, UIntPtr.Zero);
    }
    public static void Key(byte vk) {
        keybd_event(vk, 0, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(25);
        keybd_event(vk, 0, 2, UIntPtr.Zero);
    }
}
'@

        $op = [string]$cmd.op
        if ($DryRun) {
            Emit @{ ok = $true; dry = $true; op = $op; cmd = $cmd }
        }

        switch ($op) {
            'move' {
                if (-not [MouseKey]::SetCursorPos([int]$cmd.x, [int]$cmd.y)) { Fail 'SetCursorPos failed (no interactive desktop?)' }
                Emit @{ ok = $true; op = 'move'; x = [int]$cmd.x; y = [int]$cmd.y }
            }
            'click' {
                if ($null -ne $cmd.x -and $null -ne $cmd.y) {
                    if (-not [MouseKey]::SetCursorPos([int]$cmd.x, [int]$cmd.y)) { Fail 'SetCursorPos failed' }
                    Start-Sleep -Milliseconds 60
                }
                $btn = if ($cmd.button) { [string]$cmd.button } else { 'left' }
                [MouseKey]::Click($btn)
                Emit @{ ok = $true; op = 'click'; button = $btn }
            }
            'dblclick' {
                $btn = if ($cmd.button) { [string]$cmd.button } else { 'left' }
                [MouseKey]::Click($btn); Start-Sleep -Milliseconds 70; [MouseKey]::Click($btn)
                Emit @{ ok = $true; op = 'dblclick'; button = $btn }
            }
            'down' { [MouseKey]::Down('left'); Emit @{ ok = $true; op = 'down' } }
            'up' { [MouseKey]::Up('left'); Emit @{ ok = $true; op = 'up' } }
            'drag' {
                [void][MouseKey]::SetCursorPos([int]$cmd.x1, [int]$cmd.y1)
                Start-Sleep -Milliseconds 80
                [MouseKey]::Down('left')
                $steps = 24
                $sx = [int]$cmd.x1; $sy = [int]$cmd.y1; $ex = [int]$cmd.x2; $ey = [int]$cmd.y2
                for ($i = 1; $i -le $steps; $i++) {
                    $nx = [int]($sx + ($ex - $sx) * $i / $steps)
                    $ny = [int]($sy + ($ey - $sy) * $i / $steps)
                    [void][MouseKey]::SetCursorPos($nx, $ny)
                    Start-Sleep -Milliseconds 18
                }
                [MouseKey]::Up('left')
                Emit @{ ok = $true; op = 'drag'; from = @($sx, $sy); to = @($ex, $ey) }
            }
            'type' {
                $text = [string]$cmd.text
                if ($text.Length -gt 2000) { $text = $text.Substring(0, 2000) }
                [System.Windows.Forms.SendKeys]::SendWait($text)
                Emit @{ ok = $true; op = 'type'; chars = $text.Length }
            }
            'key' {
                $name = [string]$cmd.key
                $map = @{
                    'enter' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'space' = 0x20; 'backspace' = 0x08
                    'up' = 0x26; 'down' = 0x28; 'left' = 0x25; 'right' = 0x27
                    'shift' = 0x10; 'ctrl' = 0x11; 'alt' = 0x12
                    'f1' = 0x70; 'f2' = 0x71; 'f3' = 0x72; 'f4' = 0x73; 'f5' = 0x74; 'f6' = 0x75
                    'f7' = 0x76; 'f8' = 0x77; 'f9' = 0x78; 'f10' = 0x79; 'f11' = 0x7A; 'f12' = 0x7B
                }
                $k = $name.ToLower()
                if ($map.ContainsKey($k)) {
                    [MouseKey]::Key([byte]$map[$k])
                }
                elseif ($k.Length -eq 1) {
                    [System.Windows.Forms.SendKeys]::SendWait($name)
                }
                else { Fail "unknown key: $name" }
                Emit @{ ok = $true; op = 'key'; key = $k }
            }
            'scroll' {
                $n = [int]$cmd.delta
                if ($n -eq 0) { $n = -120 }
                [MouseKey]::Wheel($n)
                Emit @{ ok = $true; op = 'scroll'; delta = $n }
            }
            'wait' {
                $ms = [int]$cmd.ms
                if ($ms -lt 0) { $ms = 0 }
                if ($ms -gt 5000) { $ms = 5000 }
                Start-Sleep -Milliseconds $ms
                Emit @{ ok = $true; op = 'wait'; ms = $ms }
            }
            default { Fail "unknown input op: $op" }
        }
    }

}
catch {
    Fail $_.Exception.Message
}
