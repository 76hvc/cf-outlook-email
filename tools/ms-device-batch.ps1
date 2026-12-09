# Batch device-code login: password -> refresh_token, driving the ego browser.
#
# Microsoft removed the ROPC password grant for personal accounts, so the only way
# to turn a password into a refresh token is a real browser sign-in. This script
# does that per account and writes the survivors in the panel's import format.
#
#   pwsh -File tools/ms-device-batch.ps1 -InputFile C:\path\accounts.txt -Limit 5
#
# Input lines:  email----password  (a full 4-field line also works; extra fields are ignored)
# Output:       <OutputDir>\accounts-alive.txt   邮箱----密码----client_id----refresh_token
#               <OutputDir>\accounts-report.txt  每行的结果与原因
param(
  [Parameter(Mandatory = $true)][string]$InputFile,
  [string]$OutputDir = "",
  [int]$Limit = 0,
  [int]$DelaySec = 6
)

$ErrorActionPreference = 'Stop'
$clientId = '9e5f94bc-e8a4-4e73-b8be-63364c29d753'
$scope = 'https://graph.microsoft.com/Mail.ReadWrite offline_access'

if (-not $OutputDir) { $OutputDir = Split-Path -Parent (Resolve-Path $InputFile) }
$alivePath = Join-Path $OutputDir 'accounts-alive.txt'
$reportPath = Join-Path $OutputDir 'accounts-report.txt'

$tplPath = Join-Path $PSScriptRoot 'ms-device-login.tpl.mjs'
if (-not (Test-Path $tplPath)) { throw "找不到模板: $tplPath" }
$tpl = Get-Content $tplPath -Raw

$rows = @(Get-Content $InputFile | Where-Object { $_ -match '----' })
if ($Limit -gt 0 -and $rows.Count -gt $Limit) { $rows = $rows[0..($Limit - 1)] }

Write-Host "账号数: $($rows.Count)   client_id: $clientId"
Write-Host "输出: $alivePath"

if (-not (Test-Path $alivePath)) { New-Item -ItemType File -Path $alivePath -Force | Out-Null }
Set-Content $reportPath "# 邮箱`t结果`t详情" -Encoding utf8

$ok = 0; $fail = 0

for ($i = 0; $i -lt $rows.Count; $i++) {
  $fields = $rows[$i] -split '-{2,}'
  $email = $fields[0].Trim()
  $password = if ($fields.Count -gt 1) { $fields[1].Trim() } else { '' }
  $tag = "[$($i + 1)/$($rows.Count)]"

  if (-not $email -or -not $password) {
    Write-Host "$tag 跳过：字段不足"
    Add-Content $reportPath "$email`tSKIP`t字段不足" -Encoding utf8
    continue
  }

  # 1) device code
  try {
    $dcRaw = curl.exe -s --max-time 30 -X POST "https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode" `
      -H "Content-Type: application/x-www-form-urlencoded" `
      --data-urlencode "client_id=$clientId" --data-urlencode "scope=$scope"
    $dc = $dcRaw | ConvertFrom-Json
  } catch { $dc = $null }

  if (-not $dc.user_code) {
    Write-Host "$tag 设备码申请失败: $($dc.error_description)"
    Add-Content $reportPath "$email`tDEVICECODE_FAIL`t$($dc.error)" -Encoding utf8
    $fail++
    continue
  }

  # 2) drive the browser
  $script = $tpl.Replace('__USER_CODE__', $dc.user_code).Replace('__EMAIL__', $email).Replace('__PASSWORD__', $password)
  $scriptPath = Join-Path $env:TEMP ("ms-login-" + [guid]::NewGuid().ToString('N').Substring(0, 8) + ".mjs")
  Set-Content $scriptPath $script -Encoding utf8
  $fileUrl = 'file:///' + ($scriptPath -replace '\\', '/')

  $out = & ego-browser nodejs -e "await import('$fileUrl')" 2>&1
  $text = ($out -join "`n")
  $res = ([regex]::Match($text, 'RESULT=(\w+)')).Groups[1].Value
  $recovery = ([regex]::Match($text, 'RECOVERY=(\S+)')).Groups[1].Value
  if (-not $res) { $res = 'ERROR' }

  # 3) if the browser approved, redeem the device code for a refresh token
  if ($res -eq 'APPROVED') {
    $token = $null
    for ($p = 0; $p -lt 20; $p++) {
      Start-Sleep -Seconds 3
      $tr = curl.exe -s --max-time 30 -X POST "https://login.microsoftonline.com/consumers/oauth2/v2.0/token" `
        -H "Content-Type: application/x-www-form-urlencoded" `
        --data-urlencode "client_id=$clientId" `
        --data-urlencode "grant_type=urn:ietf:params:oauth:grant-type:device_code" `
        --data-urlencode "device_code=$($dc.device_code)" | ConvertFrom-Json
      if ($tr.refresh_token) { $token = $tr.refresh_token; break }
      if ($tr.error -and $tr.error -ne 'authorization_pending' -and $tr.error -ne 'slow_down') {
        $res = "TOKEN_$($tr.error)"
        break
      }
    }
    if ($token) {
      Add-Content $alivePath "$email----$password----$clientId----$token" -Encoding utf8
      Add-Content $reportPath "$email`tOK`ttoken 长度 $($token.Length)" -Encoding utf8
      Write-Host "$tag OK   $email"
      $ok++
    } else {
      if ($res -eq 'APPROVED') { $res = 'TOKEN_TIMEOUT' }
      Add-Content $reportPath "$email`t$res`t浏览器已通过但未取到 token" -Encoding utf8
      Write-Host "$tag FAIL $email  $res"
      $fail++
    }
  } else {
    $detail = if ($recovery) { "需要验证码 -> $recovery" } else { "见浏览器输出" }
    Add-Content $reportPath "$email`t$res`t$detail" -Encoding utf8
    Write-Host "$tag FAIL $email  $res$(if ($recovery) { " ($recovery)" })"
    $fail++
  }

  Remove-Item $scriptPath -Force -ErrorAction SilentlyContinue
  if ($i -lt $rows.Count - 1) { Start-Sleep -Seconds $DelaySec }
}

Write-Host ""
Write-Host "=========== 汇总 ==========="
Write-Host "成功: $ok"
Write-Host "失败: $fail"
Write-Host "可用清单: $alivePath"
Write-Host "明细报告: $reportPath"
