param([Parameter(Mandatory=$true)][string]$Installer)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
Set-Location $root
$install=Join-Path $root 'tmp/windows-e2e/安装 验证'
& (Join-Path $PSScriptRoot 'check-windows-manifest.ps1') -ExecutablePath $Installer
New-Item -ItemType Directory -Force $install | Out-Null
$offlineGroup='Exhibition-CI-Offline-'+[Guid]::NewGuid().ToString('N')
# 只隔离本安装包和本应用的公网访问；保留 localhost、局域网和 CI 自身上传证据的连接。
$publicNetworks=@('1.0.0.0-9.255.255.255','11.0.0.0-126.255.255.255','128.0.0.0-169.253.255.255','169.255.0.0-172.15.255.255','172.32.0.0-192.167.255.255','192.169.0.0-223.255.255.255','2000::/3')
try {
    New-NetFirewallRule -DisplayName ($offlineGroup+'-setup') -Group $offlineGroup -Program (Resolve-Path $Installer).Path -Direction Outbound -Action Block -RemoteAddress $publicNetworks -Profile Any | Out-Null
    New-NetFirewallRule -Name 'Exhibition-CI-Old-Deny' -DisplayName 'Exhibition CI old deny' -Program (Join-Path $install 'tauronic.exe') -Direction Inbound -Action Block -Profile Any | Out-Null
    $setup=Start-Process (Resolve-Path $Installer) -ArgumentList '/S',"/D=$install" -PassThru
    $null=$setup.Handle
    if(!$setup.WaitForExit(600000) -or $setup.ExitCode -ne 0){throw '禁止外网时 Windows 安装失败'}
    if(!(Test-Path (Join-Path $install '地图资源'))){throw '安装目录缺少地图资源文件夹'}
    if(Get-NetFirewallRule -Name 'Exhibition-CI-Old-Deny' -ErrorAction SilentlyContinue){throw '安装程序未清除本应用的旧拒绝规则'}
    $allow=Get-NetFirewallRule -DisplayName 'ExhibitionApp-Local-TCP' -ErrorAction Stop
    if($allow.Enabled -ne 'True' -or $allow.Action -ne 'Allow'){throw '本应用局域网 TCP 规则未启用'}
    foreach($relative in @('tauronic.exe','tools/vips/bin/vips.exe','tools/ffmpeg/bin/ffmpeg.exe','tools/ffmpeg/bin/ffprobe.exe','tools/webview2/msedgewebview2.exe')) {
        $exe=Join-Path $install $relative
        if(!(Test-Path -LiteralPath $exe)){throw "安装目录缺少运行组件：$relative"}
        New-NetFirewallRule -DisplayName ($offlineGroup+'-'+$relative) -Group $offlineGroup -Program $exe -Direction Outbound -Action Block -RemoteAddress $publicNetworks -Profile Any | Out-Null
    }
    $env:E2E_OFFLINE_FIREWALL_GROUP=$offlineGroup
    $env:VIPS_BIN=Join-Path $install 'tools/vips/bin/vips.exe'
    node scripts/create-e2e-originals.mjs (Join-Path $install '地图资源')
    if($LASTEXITCODE -ne 0){throw '测试原图生成失败'}
    $env:E2E_WINDOWS_APP=Join-Path $install 'tauronic.exe'
    pnpm exec playwright test --project=chromium-tablet
    if($LASTEXITCODE -ne 0){throw 'Windows 离线自包含与 iPad 控制端验证失败'}
    $originals=Get-Content (Join-Path $install '地图资源/test-originals.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach($original in $originals){if((Get-FileHash -LiteralPath $original.file -Algorithm SHA256).Hash.ToLowerInvariant() -ne $original.sha256){throw "原图被修改：$($original.file)"}}
    # 直接启动已安装的 Tauri 程序，协议与解码不借用独立测试服务或系统 FFmpeg。
    $env:DOTNET_CLI_HOME=Join-Path $root 'tmp/dotnet-e2e/cli'
    $env:NUGET_PACKAGES=Join-Path $root 'tmp/dotnet-e2e/packages'
    $env:DOTNET_GENERATE_ASPNET_CERTIFICATE='false'
    $env:PLAYWRIGHT_BROWSERS_PATH=Join-Path $root 'tmp/dotnet-e2e/browsers'
    $env:E2E_INSTALLED_APP=$env:E2E_WINDOWS_APP
    $env:E2E_CAMERA_VIDEO=Join-Path $root 'tmp/camera-protocol-fixture/virtual-camera.h264'
    $env:E2E_REPORT_DIR=Join-Path $root 'tmp/e2e/windows-camera'
    dotnet build tests/Exhibition.E2E/Exhibition.E2E.csproj --artifacts-path tmp/dotnet-e2e/build
    if($LASTEXITCODE -ne 0){throw 'Windows 摄像头 xUnit 项目构建失败'}
    pwsh tmp/dotnet-e2e/build/bin/Exhibition.E2E/debug/playwright.ps1 install chromium
    if($LASTEXITCODE -ne 0){throw 'Windows 摄像头测试浏览器准备失败'}
    pnpm test:e2e:dotnet
    if($LASTEXITCODE -ne 0){throw '已安装 Windows 程序摄像头协议联测失败'}
} finally {
    Get-NetFirewallRule -Group $offlineGroup -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    Remove-Item Env:E2E_OFFLINE_FIREWALL_GROUP -ErrorAction SilentlyContinue
}
