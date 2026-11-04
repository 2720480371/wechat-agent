param(
    [string]$DataDirectory = (Join-Path $env:APPDATA 'WechatWorkbench'),
    [string]$OutputFile = (Join-Path $PSScriptRoot 'Wechat-Agent-Login-Diagnostic.json')
)
$ErrorActionPreference = 'Stop'
try {
    $qrRoot = Join-Path $DataDirectory 'storage\private\qrcode'
    if (-not (Test-Path -LiteralPath $qrRoot -PathType Container)) {
        throw 'missing login directory'
    }
    $latest = Get-ChildItem -LiteralPath $qrRoot -Directory | ForEach-Object {
        $file = Join-Path $_.FullName 'trace.json'
        if (Test-Path -LiteralPath $file -PathType Leaf) { Get-Item -LiteralPath $file }
    } | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
    if (-not $latest) { throw 'missing trace' }
    $trace = Get-Content -LiteralPath $latest.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
    $stages = @('GetLoginQRCode', 'QRImage', 'CheckLoginQRCode', 'ManualAuth', 'SecAutoAuth', 'SessionHandoff', 'ManagedLogin')
    $states = @('waiting', 'scanned', 'confirmed', 'expired', 'cancelled', 'sending', 'response', 'accepted', 'failed', 'halted', 'aborted', 'evidence_write_failed', 'idc_redirect_applied')
    $types = @('AuthError', 'ServerError', 'WireError', 'OSError', 'FileNotFoundError', 'PermissionError', 'TimeoutError', 'ConnectionError', 'ValueError', 'UnicodeDecodeError', 'InvalidTag', 'InvalidSignature')
    $events = @(foreach ($event in $trace.events) {
        if ($event.stage -notin $stages -or $event.state -notin $states) { continue }
        $ret = $event.ret
        if ($null -eq $ret) { $ret = $event.detail.ret }
        $number = 0L
        $safeRet = $null
        if ([long]::TryParse([string]$ret, [ref]$number) -and $number -ge -2147483648 -and $number -le 2147483647) { $safeRet = $number }
        $type = $event.detail.error_type
        if ($type -and $type -notin $types) { $type = 'OtherError' }
        [ordered]@{ stage = $event.stage; state = $event.state; ret = $safeRet; error_type = $type }
    })
    if (-not $events.Count) { throw 'no recognized events' }
    [ordered]@{ events = $events } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $OutputFile -Encoding UTF8
    Write-Host '已生成 Wechat-Agent-Login-Diagnostic.json。只需发送这个摘要文件，不要发送原始日志或二维码。'
    exit 0
} catch {
    Write-Host '未能生成摘要：没有可读取的有效登录记录，或输出位置不可写。请先解压工具，并确认此前在本机发起过登录。'
    exit 1
}
