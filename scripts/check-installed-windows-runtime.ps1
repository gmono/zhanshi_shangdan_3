param(
    [Parameter(Mandatory=$true)][string]$InstallDir,
    [int]$RootProcessId = 0,
    [string]$FirewallGroup = '',
    [Parameter(Mandatory=$true)][string]$ReportFile
)
$ErrorActionPreference = 'Stop'
# 从 pwsh 7 启动系统 Windows PowerShell 5.1 时，不能继承 .NET Core 的模块路径。
# 这里只使用当前 Windows 自带模块，不安装任何验收组件。
if ($PSVersionTable.PSEdition -eq 'Desktop') { $env:PSModulePath = Join-Path $PSHOME 'Modules' }
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$install = (Resolve-Path -LiteralPath $InstallDir).Path
$tools = Join-Path $install 'tools'
$manifestPath = Join-Path $tools '运行依赖清单.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($manifest.version -ne 1 -or $manifest.files.Count -lt 10) { throw '安装目录内的依赖清单无效' }
foreach ($entry in $manifest.files) {
    if ($entry.path -match '(^|[/\\])\.\.([/\\]|$)' -or [IO.Path]::IsPathRooted($entry.path)) { throw '依赖清单含有安装目录外的路径' }
    $file = Join-Path $tools $entry.path
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "安装包遗漏依赖：$($entry.path)" }
    if ((Get-Item -LiteralPath $file).Length -ne $entry.bytes -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() -ne $entry.sha256) {
        throw "安装后的依赖与构建清单不一致：$($entry.path)"
    }
}

$work = Join-Path ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($ReportFile))) 'offline-media-check'
New-Item -ItemType Directory -Force $work | Out-Null
$jpeg = Join-Path $work 'encoded.jpg'
$ffmpeg = Join-Path $tools 'ffmpeg/bin/ffmpeg.exe'
$oldPath = $env:PATH
try {
    $env:PATH = "$env:WINDIR/System32;$env:WINDIR"
    & (Join-Path $tools 'vips/bin/vips.exe') --version
    if ($LASTEXITCODE -ne 0) { throw '内置图片处理器依赖客户机器上的其他组件' }
    & $ffmpeg -nostdin -hide_banner -loglevel error -f lavfi -i 'color=c=white:s=2400x1800:d=0.04' -frames:v 1 -c:v mjpeg -pix_fmt yuvj420p -y $jpeg
    if ($LASTEXITCODE -ne 0) { throw '内置相机组件在最小系统 PATH 下无法生成 JPEG' }
    $probeText = & (Join-Path $tools 'ffmpeg/bin/ffprobe.exe') -v error -select_streams v:0 -show_entries stream=codec_name,width,height -of json $jpeg
    if ($LASTEXITCODE -ne 0) { throw '内置相机组件无法重新读取 JPEG' }
    $probe = ($probeText -join "`n") | ConvertFrom-Json
    if ($probe.streams[0].width -ne 2400 -or $probe.streams[0].height -ne 1800 -or $probe.streams[0].codec_name -ne 'mjpeg') { throw '离线 JPEG 编解码结果不正确' }
} finally { $env:PATH = $oldPath }

$rendererPaths = @()
if ($RootProcessId -gt 0) {
    $deadline = (Get-Date).AddSeconds(40)
    do {
        $processes = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, ExecutablePath)
        $descendants = New-Object 'Collections.Generic.HashSet[int]'
        $null = $descendants.Add($RootProcessId)
        do {
            $changed = $false
            foreach ($process in $processes) {
                if ($descendants.Contains([int]$process.ParentProcessId) -and $descendants.Add([int]$process.ProcessId)) { $changed = $true }
            }
        } while ($changed)
        $renderers = @($processes | Where-Object { $_.Name -eq 'msedgewebview2.exe' -and $descendants.Contains([int]$_.ProcessId) })
        if ($renderers.Count -gt 0) { break }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadline)
    if ($renderers.Count -eq 0) { throw '未找到已安装应用自己的 WebView2 子进程' }
    $runtimeRoot = (Join-Path $tools 'webview2').TrimEnd('\') + '\'
    foreach ($renderer in $renderers) {
        if (!$renderer.ExecutablePath -or !$renderer.ExecutablePath.StartsWith($runtimeRoot, [StringComparison]::OrdinalIgnoreCase)) {
            throw "应用借用了安装目录外的 WebView2：$($renderer.ExecutablePath)"
        }
    }
    $rendererPaths = @($renderers | Select-Object -ExpandProperty ExecutablePath -Unique)
}

$internetBlocked = $false
if ($FirewallGroup) {
    $rules = @(Get-NetFirewallRule -Group $FirewallGroup -ErrorAction Stop)
    if ($rules.Count -lt 6 -or @($rules | Where-Object { $_.Enabled -ne 'True' -or $_.Action -ne 'Block' -or $_.Direction -ne 'Outbound' }).Count -gt 0) {
        throw '验收程序没有真正启用本应用的外网隔离规则'
    }
    $internetBlocked = $true
}
# 直接核对安装后的 PE 导入表，不能因 CI 恰好装有 VC++ 运行库而漏报动态依赖。
$peBytes = [IO.File]::ReadAllBytes((Join-Path $install 'tauronic.exe'))
$peOffset = [BitConverter]::ToInt32($peBytes, 0x3c)
$optional = $peOffset + 24
if ([BitConverter]::ToUInt16($peBytes, $optional) -ne 0x20b) { throw '安装后的主程序不是 Windows x64 PE' }
$sectionCount = [BitConverter]::ToUInt16($peBytes, $peOffset + 6)
$sectionStart = $optional + [BitConverter]::ToUInt16($peBytes, $peOffset + 20)
function Resolve-PeRva([uint32]$rva) {
    for ($index = 0; $index -lt $sectionCount; $index++) {
        $section = $sectionStart + $index * 40
        $virtual = [BitConverter]::ToUInt32($peBytes, $section + 12)
        $length = [Math]::Max([BitConverter]::ToUInt32($peBytes, $section + 8), [BitConverter]::ToUInt32($peBytes, $section + 16))
        if ($rva -ge $virtual -and $rva - $virtual -lt $length) {
            return [int]([BitConverter]::ToUInt32($peBytes, $section + 20) + $rva - $virtual)
        }
    }
    throw '主程序 PE 导入表地址无效'
}
$nativeImports = @()
$importRva = [BitConverter]::ToUInt32($peBytes, $optional + 112 + 8)
if ($importRva -ne 0) {
    $position = Resolve-PeRva $importRva
    for ($index = 0; $index -lt 2000; $index++) {
        $nameRva = [BitConverter]::ToUInt32($peBytes, $position + $index * 20 + 12)
        if ($nameRva -eq 0) { break }
        $start = Resolve-PeRva $nameRva
        $end = $start
        while ($peBytes[$end] -ne 0) { $end++ }
        $nativeImports += [Text.Encoding]::ASCII.GetString($peBytes, $start, $end - $start)
    }
}
if (@($nativeImports | Where-Object { $_ -match '^(vcruntime\d|msvcp\d|msvcr\d|concrt\d|vcomp\d|ucrtbased\.dll)' }).Count -gt 0) { throw '主程序仍直接依赖外部 VC++ 运行库' }
$peBytes = $null
$report = [ordered]@{
    passed = $true
    nativeImports = @($nativeImports)
    mainExecutableRequiresExternalVCRuntime = $false
    checkedDependencyFiles = $manifest.files.Count
    sourceVersions = $manifest.sources
    minimalSystemPathMediaPassed = $true
    jpegWidth = $probe.streams[0].width
    jpegHeight = $probe.streams[0].height
    bundledWebviewProcessesVerified = ($rendererPaths.Count -gt 0)
    rendererPaths = @($rendererPaths)
    publicInternetBlocked = $internetBlocked
    installDir = $install
}
$json = $report | ConvertTo-Json -Depth 8
[IO.File]::WriteAllText([IO.Path]::GetFullPath($ReportFile), $json, (New-Object Text.UTF8Encoding($false)))
Write-Host "安装目录运行组件检查通过：$($manifest.files.Count) 个文件"
