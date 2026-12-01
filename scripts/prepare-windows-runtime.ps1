$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Split-Path $PSScriptRoot -Parent
$sources = Get-Content (Join-Path $PSScriptRoot 'windows-runtime-sources.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$tools = Join-Path $root 'src-tauri/tools'
$cache = Join-Path $root 'tmp/windows-runtime'
New-Item -ItemType Directory -Force $tools, $cache | Out-Null

function Get-VerifiedArchive($source) {
    $file = Join-Path $cache ([Uri]$source.url).Segments[-1]
    if (!(Test-Path -LiteralPath $file)) {
        Invoke-WebRequest $source.url -OutFile $file -TimeoutSec 600 -MaximumRetryCount 5 -RetryIntervalSec 5
    }
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() -ne $source.sha256) {
        throw "构建依赖 SHA-256 不匹配：$([IO.Path]::GetFileName($file))"
    }
    return $file
}

$ffmpegArchive = Get-VerifiedArchive $sources.ffmpeg
$ffmpegStage = Join-Path $cache 'ffmpeg-extracted'
New-Item -ItemType Directory -Force $ffmpegStage | Out-Null
Expand-Archive -LiteralPath $ffmpegArchive -DestinationPath $ffmpegStage -Force
$ffmpeg = @(Get-ChildItem -LiteralPath $ffmpegStage -Filter ffmpeg.exe -File -Recurse)
if ($ffmpeg.Count -ne 1) { throw 'FFmpeg 压缩包中的主程序不唯一' }
$ffmpegRoot = Split-Path $ffmpeg[0].Directory.FullName -Parent
$ffmpegTarget = Join-Path $tools 'ffmpeg'
if (Test-Path -LiteralPath $ffmpegTarget) { Remove-Item -LiteralPath $ffmpegTarget -Recurse -Force }
New-Item -ItemType Directory -Force $ffmpegTarget | Out-Null
# 整体保留官方包中的 DLL、许可证和构建说明，不只复制 ffmpeg.exe。
Copy-Item (Join-Path $ffmpegRoot '*') $ffmpegTarget -Recurse -Force

$webviewArchive = Get-VerifiedArchive $sources.webview2
$webviewStage = Join-Path $cache 'webview2-extracted'
New-Item -ItemType Directory -Force $webviewStage | Out-Null
& "$env:WINDIR/System32/expand.exe" $webviewArchive '-F:*' $webviewStage | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'WebView2 固定运行时解包失败' }
$webview = @(Get-ChildItem -LiteralPath $webviewStage -Filter msedgewebview2.exe -File -Recurse)
if ($webview.Count -ne 1) { throw 'WebView2 压缩包中的主程序不唯一' }
$signature = Get-AuthenticodeSignature -LiteralPath $webview[0].FullName
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation(?:,|$)') {
    throw 'WebView2 微软代码签名校验失败'
}
if (!$webview[0].VersionInfo.ProductVersion.StartsWith($sources.webview2.version)) {
    throw 'WebView2 固定运行时版本与构建配置不一致'
}
$webviewTarget = Join-Path $tools 'webview2'
if (Test-Path -LiteralPath $webviewTarget) { Remove-Item -LiteralPath $webviewTarget -Recurse -Force }
New-Item -ItemType Directory -Force $webviewTarget | Out-Null
Copy-Item (Join-Path $webview[0].Directory.FullName '*') $webviewTarget -Recurse -Force

$oldPath = $env:PATH
try {
    $env:PATH = "$env:WINDIR/System32;$env:WINDIR"
    & (Join-Path $ffmpegTarget 'bin/ffmpeg.exe') -hide_banner -version
    if ($LASTEXITCODE -ne 0) { throw '内置 FFmpeg 在最小系统 PATH 下不能启动' }
    & (Join-Path $tools 'vips/bin/vips.exe') --version
    if ($LASTEXITCODE -ne 0) { throw '内置 libvips 在最小系统 PATH 下不能启动' }
} finally { $env:PATH = $oldPath }

$files = foreach ($folder in @('vips', 'ffmpeg', 'webview2')) {
    foreach ($file in Get-ChildItem -LiteralPath (Join-Path $tools $folder) -File -Recurse) {
        [ordered]@{
            path = [IO.Path]::GetRelativePath($tools, $file.FullName).Replace('\', '/')
            bytes = $file.Length
            sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        }
    }
}
$manifest = [ordered]@{ version = 1; sources = $sources; files = @($files) }
$manifest | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $tools '运行依赖清单.json') -Encoding utf8NoBOM
Write-Host "已准备安装目录内的全部运行组件：$($files.Count) 个文件"
