# elevated.ps1 - run ONE command with administrator rights, result written to a file.
# The bot itself stays non-elevated on purpose: UWP apps (notepad, calculator,
# settings) refuse to activate from an elevated process, so keeping the host
# process normal is what makes "open app" work at all.
#
# Usage (the only way this should be called):
#   Start-Process powershell -Verb RunAs -ArgumentList '-File','elevated.ps1',
#       '-CommandBase64','<b64>','-OutFile','<path>'
#
# The UAC prompt is the user's confirmation. Nothing here is silent.

param(
    [Parameter(Mandatory = $true)][string]$CommandBase64,
    [Parameter(Mandatory = $true)][string]$OutFile
)

$ErrorActionPreference = 'Stop'

function Write-Result($obj) {
    $json = $obj | ConvertTo-Json -Compress -Depth 5
    [System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))
}

try {
    $bytes = [Convert]::FromBase64String($CommandBase64)
    $script = [System.Text.Encoding]::UTF8.GetString($bytes)

    $out = & powershell -NoProfile -ExecutionPolicy Bypass -Command $script 2>&1 | Out-String
    Write-Result @{ ok = $true; output = $out.Trim() }
}
catch {
    Write-Result @{ ok = $false; msg = $_.Exception.Message }
}
