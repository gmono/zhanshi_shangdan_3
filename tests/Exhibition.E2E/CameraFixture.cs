using System.Diagnostics;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text.Json.Nodes;
using Microsoft.Playwright;
using Microsoft.Win32;
using Xunit;

namespace Exhibition.E2E;

public sealed class CameraFixture : IAsyncLifetime
{
    public VirtualCamera Device { get; } = new();
    public HttpClient Api { get; } = new() { BaseAddress = new Uri("http://127.0.0.1:1422"), Timeout = TimeSpan.FromSeconds(45) };
    public string Report { get; } = Environment.GetEnvironmentVariable("E2E_REPORT_DIR") ?? throw new Exception("请使用 pnpm test:e2e:dotnet 启动");
    public string Origin { get; } = Environment.GetEnvironmentVariable("E2E_DOTNET_ORIGIN") ?? "http://127.0.0.1:1440";
    public IPlaywright Playwright { get; private set; } = null!;
    public IBrowser Browser { get; private set; } = null!;
    public IBrowser? NativeBrowser { get; private set; }
    public IPage? NativeDisplay { get; private set; }
    public string? InstalledApp { get; } = Environment.GetEnvironmentVariable("E2E_INSTALLED_APP");
    private Process? service;
    private ProcessStartInfo serviceStart = null!;
    private int generation;
    private int nativeDebugPort;
    private readonly List<(string Path, string Name, object? Value, RegistryValueKind Kind)> nativePolicies = [];
    private readonly List<Task> output = [];

    public async Task InitializeAsync()
    {
        Directory.CreateDirectory(Report);
        foreach (var port in new[] { 1422, 8787 })
        {
            var reservation = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, port);
            try { reservation.Start(); } catch (System.Net.Sockets.SocketException) { throw new Exception($"测试端口 {port} 已占用；不连接或修改已有应用"); } finally { reservation.Stop(); }
        }
        await Device.StartAsync(Report);
        var binary = InstalledApp ?? Environment.GetEnvironmentVariable("E2E_NATIVE_BINARY") ?? throw new Exception("缺少 Rust 服务路径");
        var root = Path.Combine(Report, "camera-root-" + Guid.NewGuid().ToString("N")); Directory.CreateDirectory(root);
        var start = new ProcessStartInfo(binary) { RedirectStandardOutput = true, RedirectStandardError = true };
        if (InstalledApp == null) { start.ArgumentList.Add("--camera"); start.ArgumentList.Add(root); }
        else
        {
            if (!OperatingSystem.IsWindows()) throw new Exception("安装包摄像头验收必须在 Windows 执行");
            nativeDebugPort = FreeTcpPort();
            // 管理员进程会忽略 WEBVIEW2_* 环境变量；只对本测试应用设置 HKLM 策略，并在清理时恢复。
            SetNativePolicy("AdditionalBrowserArguments", $"--remote-debugging-port={nativeDebugPort} --remote-allow-origins=*");
            SetNativePolicy("UserDataFolder", Path.GetFullPath(Path.Combine(Path.GetDirectoryName(InstalledApp)!, "..", "webview2-" + Guid.NewGuid().ToString("N"))));
            foreach (var key in start.Environment.Keys.Where(key => key.Equals("PATH", StringComparison.OrdinalIgnoreCase)).ToArray()) start.Environment.Remove(key);
            var system = Environment.GetEnvironmentVariable("SystemRoot") ?? throw new Exception("缺少 SystemRoot");
            start.Environment["PATH"] = Path.Combine(system, "System32") + ";" + system;
        }
        serviceStart = start;
        await StartService();
        Playwright = await Microsoft.Playwright.Playwright.CreateAsync();
        Browser = await Playwright.Chromium.LaunchAsync(new BrowserTypeLaunchOptions { ExecutablePath = Environment.GetEnvironmentVariable("E2E_CHROMIUM_EXECUTABLE"), Headless = true });
        if (InstalledApp != null)
        {
            using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(2) };
            try
            {
                await Eventually(async () => { try { using var response = await client.GetAsync($"http://127.0.0.1:{nativeDebugPort}/json/version"); return response.IsSuccessStatusCode; } catch (HttpRequestException) { return false; } catch (TaskCanceledException) { return false; } }, "连接已安装 Tauri 窗口的 WebView2 调试端口", 30);
            }
            finally { await SaveNativeDiagnostics(); }
            NativeBrowser = await Playwright.Chromium.ConnectOverCDPAsync($"http://127.0.0.1:{nativeDebugPort}");
            await Eventually(async () =>
            {
                foreach (var page in NativeBrowser.Contexts.SelectMany(context => context.Pages))
                {
                    try { if (await page.EvaluateAsync<bool>("() => !!document.querySelector('.display-page')")) { NativeDisplay = page; return true; } }
                    catch (Microsoft.Playwright.PlaywrightException) { }
                }
                return false;
            }, "定位已安装程序的原生展示窗口", 30);
        }
    }
    private void SetNativePolicy(string policy, string value)
    {
        if (!OperatingSystem.IsWindows()) throw new Exception("WebView2 测试策略仅用于 Windows");
        var path = @"SOFTWARE\Policies\Microsoft\Edge\WebView2\" + policy;
        var name = Path.GetFileName(InstalledApp!);
        using var key = Registry.LocalMachine.CreateSubKey(path, writable: true);
        var previous = key.GetValue(name);
        nativePolicies.Add((path, name, previous, previous == null ? RegistryValueKind.String : key.GetValueKind(name)));
        key.SetValue(name, value, RegistryValueKind.String);
    }
    private void RestoreNativePolicies()
    {
        if (!OperatingSystem.IsWindows()) return;
        foreach (var policy in nativePolicies.AsEnumerable().Reverse())
        {
            using var key = Registry.LocalMachine.CreateSubKey(policy.Path, writable: true);
            if (policy.Value == null) key.DeleteValue(policy.Name, throwOnMissingValue: false);
            else key.SetValue(policy.Name, policy.Value, policy.Kind);
        }
        nativePolicies.Clear();
    }
    private async Task SaveNativeDiagnostics()
    {
        var start = new ProcessStartInfo("powershell.exe") { RedirectStandardOutput = true, RedirectStandardError = true };
        start.ArgumentList.Add("-NoProfile"); start.ArgumentList.Add("-Command");
        start.ArgumentList.Add("@{ processes = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('tauronic.exe','msedgewebview2.exe') } | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine); listeners = @(Get-NetTCPConnection -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess) } | ConvertTo-Json -Depth 5");
        using var process = Process.Start(start)!;
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync();
        await File.WriteAllTextAsync(Path.Combine(Report, "native-webview-processes.json"), await stdout);
        await File.WriteAllTextAsync(Path.Combine(Report, "native-webview-start.json"), System.Text.Json.JsonSerializer.Serialize(new { appPid = service?.Id, nativeDebugPort, policyScope = "HKLM / tauronic.exe", diagnosticExitCode = process.ExitCode, diagnosticError = await stderr }));
    }
    private static int FreeTcpPort()
    {
        var listener = new TcpListener(System.Net.IPAddress.Loopback, 0);
        listener.Start();
        var port = ((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }
    private async Task StartService()
    {
        service = Process.Start(serviceStart)!;
        var suffix = generation++ == 0 ? "" : "-restart-" + generation;
        output.Add(CopyLog(service.StandardOutput, Path.Combine(Report, "rust-stdout" + suffix + ".log")));
        output.Add(CopyLog(service.StandardError, Path.Combine(Report, "rust-stderr" + suffix + ".log")));
        await Eventually(async () => { if (service.HasExited) throw new Exception("Rust 相机测试服务提前退出，请查看日志"); try { using var response = await Api.GetAsync("/camera/config"); return response.IsSuccessStatusCode; } catch (HttpRequestException) { return false; } }, "真实 Rust 相机服务启动", 30);
    }
    public async Task RestartService()
    {
        if (service == null) throw new Exception("尚未启动测试服务");
        if (!service.HasExited) { service.Kill(entireProcessTree: true); await service.WaitForExitAsync(); }
        await Task.WhenAll(output); output.Clear(); service.Dispose();
        await StartService();
    }
    private static async Task CopyLog(StreamReader source, string destination) { await using var target = new StreamWriter(destination); while (await source.ReadLineAsync() is { } line) { await target.WriteLineAsync(line); await target.FlushAsync(); } }
    public async Task<JsonObject> Get(string path) => (await Api.GetFromJsonAsync<JsonObject>(path))!;
    public void AssertInstalledDecoder()
    {
        if (InstalledApp == null) return;
        var expected = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(InstalledApp)!, "tools", "ffmpeg", "bin", "ffmpeg.exe"));
        var paths = new List<string>();
        foreach (var process in Process.GetProcessesByName("ffmpeg"))
            using (process) { if (process.MainModule?.FileName is { } path) paths.Add(Path.GetFullPath(path)); }
        Assert.Contains(paths, path => path.Equals(expected, StringComparison.OrdinalIgnoreCase));
        File.WriteAllText(Path.Combine(Report, "installed-camera-runtime.json"), System.Text.Json.JsonSerializer.Serialize(new { app = InstalledApp, decoder = expected, processes = paths, minimalSystemPath = true }));
    }
    public static async Task Eventually(Func<Task<bool>> check, string condition, int seconds = 20)
    {
        var deadline = DateTime.UtcNow.AddSeconds(seconds);
        while (DateTime.UtcNow < deadline) { if (await check()) return; await Task.Delay(150); }
        Assert.Fail("等待超时：" + condition);
    }
    public async Task DisposeAsync()
    {
        try
        {
            if (Browser != null) await Browser.CloseAsync();
            Playwright?.Dispose();
            if (service != null && !service.HasExited) { service.Kill(entireProcessTree: true); await service.WaitForExitAsync(); }
            await Task.WhenAll(output);
            await File.WriteAllTextAsync(Path.Combine(Report, "protocol-evidence.json"), System.Text.Json.JsonSerializer.Serialize(new { probes = Device.Probes.ToArray(), probeInterfaces = Device.ProbeInterfaces.Distinct().ToArray(), operations = Device.Operations.ToArray() }, new System.Text.Json.JsonSerializerOptions { WriteIndented = true }));
            await Device.DisposeAsync(); Api.Dispose(); service?.Dispose();
        }
        finally { RestoreNativePolicies(); }
    }
}

[CollectionDefinition("真实摄像头服务", DisableParallelization = true)]
public class CameraCollection : ICollectionFixture<CameraFixture> { }
