$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
& node --version
if ($LASTEXITCODE -ne 0) { throw '请先安装 Node.js 22.18 或更新版本' }
& npm.cmd ci
if ($LASTEXITCODE -ne 0) { throw '前后端依赖安装失败' }
& python -m venv .venv
if ($LASTEXITCODE -ne 0) { throw '请安装 Python 3.12 或更新版本' }
New-Item -ItemType Directory -Force -Path '.\storage\cache\pip','.\storage\tmp' | Out-Null
$previousTemp=$env:TEMP; $previousTmp=$env:TMP
try {
  $env:TEMP=(Resolve-Path -LiteralPath '.\storage\tmp').Path; $env:TMP=$env:TEMP
  & .\.venv\Scripts\python.exe -m pip install --cache-dir '.\storage\cache\pip' -r runtime/requirements.txt
  if ($LASTEXITCODE -ne 0) { throw '登录与文档解析依赖安装失败' }
} finally { $env:TEMP=$previousTemp; $env:TMP=$previousTmp }
& npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw '构建失败' }
Write-Host '安装完成。运行 .\start.ps1，然后打开终端显示的本机管理链接。'
