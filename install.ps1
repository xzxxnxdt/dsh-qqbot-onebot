# ── qq-dsh-bot 安装/卸载脚本 ──
# 把 OneBot 插件挂进 DSH 的 desktop profile。
#
# 用法：
#   .\install.ps1          # 安装
#   .\install.ps1 -Remove  # 卸载

param(
  [switch]$Remove
)

$ErrorActionPreference = "Stop"

$BotDir   = $PSScriptRoot   # 本脚本就放在本插件根目录
$DshHome  = Join-Path $env:USERPROFILE ".dsh"
$Profile  = Join-Path $DshHome "profiles\desktop"
$LinkPath = Join-Path $Profile "node_modules\dsh-qqbot-onebot"
$PkgJson  = Join-Path $Profile "package.json"
$PatchYml = Join-Path $Profile "cordis.patch.yml"

function Write-Step($n, $msg) { Write-Host "[$n] $msg" -ForegroundColor Cyan }
function Write-Ok($msg)       { Write-Host "    [ok] $msg" -ForegroundColor Green }
function Write-Warn($msg)     { Write-Host "    [!] $msg" -ForegroundColor Yellow }

# 无 BOM UTF-8 写文件：PS 5.1 的 Set-Content -Encoding UTF8 会加 BOM，
# 而 DSH 读 cordis.patch.yml / package.json 时遇到 BOM 会报错或解析失败。
function Write-Utf8NoBom {
  param([string]$Path, [string]$Content)
  [System.IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding($false)))
}

function Append-Utf8NoBom {
  param([string]$Path, [string]$Content)
  $enc = New-Object System.Text.UTF8Encoding($false)
  $append = $true
  $sw = New-Object System.IO.StreamWriter($Path, $append, $enc)
  try { $sw.Write($Content) } finally { $sw.Close() }
}

if (-not (Test-Path $BotDir)) {
  Write-Host "找不到插件目录：$BotDir" -ForegroundColor Red
  exit 1
}
if (-not (Test-Path $Profile)) {
  Write-Host "找不到 DSH profile：$Profile" -ForegroundColor Red
  Write-Host "先启动一次 DeepSeek Harness，让它生成 profile。" -ForegroundColor Yellow
  exit 1
}

# ══════════════════════════ 卸载 ══════════════════════════
if ($Remove) {
  Write-Step "1/3" "删除 node_modules 链接"
  if (Test-Path $LinkPath) {
    Remove-Item $LinkPath -Recurse -Force
    Write-Ok "已删除 $LinkPath"
  } else {
    Write-Warn "链接不存在，跳过"
  }

  Write-Step "2/3" "从 package.json 移除依赖"
  $raw = Get-Content $PkgJson -Raw -Encoding UTF8
  if ($raw -match 'dsh-qqbot-onebot') {
    $obj = $raw | ConvertFrom-Json
    $obj.dependencies.PSObject.Properties.Remove('dsh-qqbot-onebot')
    $json = $obj | ConvertTo-Json -Depth 10
    Write-Utf8NoBom -Path $PkgJson -Content $json
    Write-Ok "已从 dependencies 移除"
  } else {
    Write-Warn "package.json 里没有该依赖，跳过"
  }

  Write-Step "3/3" "处理 cordis.patch.yml"
  Write-Warn "im-onebot 配置条目保留着（默认 disabled），不影响启动"
  Write-Warn "要彻底清掉请手动删除含 'id: im-onebot' 的那一段"

  Write-Host ""
  Write-Host "卸载完成。重启 DSH 生效。" -ForegroundColor Green
  exit 0
}

# ══════════════════════════ 安装 ══════════════════════════

Write-Step "1/4" "备份 profile 配置"
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
Copy-Item $PkgJson  "$PkgJson.bak-$stamp"  -Force
Copy-Item $PatchYml "$PatchYml.bak-$stamp" -Force
Write-Ok "备份到 *.bak-$stamp"

Write-Step "2/4" "登记依赖到 package.json"
$raw = Get-Content $PkgJson -Raw -Encoding UTF8
if ($raw -match 'dsh-qqbot-onebot') {
  Write-Warn "依赖已存在，跳过"
} else {
  $obj = $raw | ConvertFrom-Json
  $normalized = ($BotDir -replace '\\', '/')
  $obj.dependencies | Add-Member -NotePropertyName 'dsh-qqbot-onebot' -NotePropertyValue "link:$normalized" -Force
  # 关键：把插件加进 bundles，否则 DSH 根本不加载它（bundles 是实际加载列表）
  $bundles = @($obj.dsh.profile.bundles)
  if ($bundles -notcontains 'dsh-qqbot-onebot') {
    $obj.dsh.profile.bundles = @($bundles) + @('dsh-qqbot-onebot')
    Write-Ok "已把 dsh-qqbot-onebot 加进 dsh.profile.bundles"
  }
  $json = $obj | ConvertTo-Json -Depth 10
  Write-Utf8NoBom -Path $PkgJson -Content $json
  Write-Ok "added link:$normalized"
}

Write-Step "3/4" "创建 node_modules 链接"
if (Test-Path $LinkPath) {
  Remove-Item $LinkPath -Recurse -Force
}
New-Item -ItemType Junction -Path $LinkPath -Target $BotDir | Out-Null
Write-Ok "junction -> $BotDir"

Write-Step "4/4" "检查 cordis.patch.yml"
$patchRaw = Get-Content $PatchYml -Raw -Encoding UTF8
if ($patchRaw -match 'id:\s*im-onebot') {
  Write-Ok "im-onebot 配置已存在"
} else {
  $block = @"

# OneBot v11 (SnowLuma / NapCat) channel: route QQ messages into the dsh agent loop.
# Set disabled to false after filling selfId/wsUrl, then restart dsh.
- id: im-onebot
  disabled: true
  config:
    wsUrl: 'ws://127.0.0.1:3001'
    token: ''
    selfId: ''
    ownerQq: ''
    requireMention: true
    textChunkLimit: 4500
    sessionIdleTimeout: 1800000
    historyLimit: 10
    access:
      c2cMode: open
      c2cAllow: []
      groupMode: open
      groupAllow: []
    debug: false
"@
  Append-Utf8NoBom -Path $PatchYml -Content $block
  Write-Ok "已追加 im-onebot 配置（默认 disabled）"
}

Write-Host ""
Write-Host "安装完成。" -ForegroundColor Green
Write-Host ""
Write-Host "下一步：" -ForegroundColor Cyan
Write-Host "  1. 编辑 $PatchYml"
Write-Host "     找到 id: im-onebot，填 selfId（机器人的 QQ 号）和 token"
Write-Host "     把 disabled: true 改成 false"
Write-Host "  2. 确认 OneBot v11 的 WebSocket 服务在 127.0.0.1:3001（SnowLuma 默认端口）"
Write-Host "  3. 重启 DeepSeek Harness"
Write-Host "  4. 在 QQ 里给机器人发消息，日志里搜 im-onebot"
