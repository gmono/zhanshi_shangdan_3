using System.Diagnostics;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Microsoft.Playwright;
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
    private Process? service;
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
        var binary = Environment.GetEnvironmentVariable("E2E_NATIVE_BINARY") ?? throw new Exception("缺少 Rust 服务路径");
        var root = Path.Combine(Report, "camera-root-" + Guid.NewGuid().ToString("N")); Directory.CreateDirectory(root);
        var start = new ProcessStartInfo(binary) { RedirectStandardOutput = true, RedirectStandardError = true };
        start.ArgumentList.Add("--camera"); start.ArgumentList.Add(root);
        service = Process.Start(start)!;
        output.Add(CopyLog(service.StandardOutput, Path.Combine(Report, "rust-stdout.log")));
        output.Add(CopyLog(service.StandardError, Path.Combine(Report, "rust-stderr.log")));
        await Eventually(async () => { if (service.HasExited) throw new Exception("Rust 相机测试服务提前退出，请查看日志"); try { return (await Api.GetAsync("/camera/config")).IsSuccessStatusCode; } catch (HttpRequestException) { return false; } }, "真实 Rust 相机服务启动", 30);
        Playwright = await Microsoft.Playwright.Playwright.CreateAsync();
        Browser = await Playwright.Chromium.LaunchAsync(new BrowserTypeLaunchOptions { ExecutablePath = Environment.GetEnvironmentVariable("E2E_CHROMIUM_EXECUTABLE"), Headless = true });
    }
    private static async Task CopyLog(StreamReader source, string destination) { await using var target = new StreamWriter(destination); while (await source.ReadLineAsync() is { } line) { await target.WriteLineAsync(line); await target.FlushAsync(); } }
    public async Task<JsonObject> Get(string path) => (await Api.GetFromJsonAsync<JsonObject>(path))!;
    public static async Task Eventually(Func<Task<bool>> check, string condition, int seconds = 20)
    {
        var deadline = DateTime.UtcNow.AddSeconds(seconds);
        while (DateTime.UtcNow < deadline) { if (await check()) return; await Task.Delay(150); }
        Assert.Fail("等待超时：" + condition);
    }
    public async Task DisposeAsync()
    {
        if (Browser != null) await Browser.CloseAsync();
        Playwright?.Dispose();
        if (service != null && !service.HasExited) { service.Kill(entireProcessTree: true); await service.WaitForExitAsync(); }
        await Task.WhenAll(output);
        await File.WriteAllTextAsync(Path.Combine(Report, "protocol-evidence.json"), System.Text.Json.JsonSerializer.Serialize(new { probes = Device.Probes.ToArray(), operations = Device.Operations.ToArray() }, new System.Text.Json.JsonSerializerOptions { WriteIndented = true }));
        await Device.DisposeAsync(); Api.Dispose(); service?.Dispose();
    }
}

[CollectionDefinition("真实摄像头服务", DisableParallelization = true)]
public class CameraCollection : ICollectionFixture<CameraFixture> { }
