using System.Text.Json.Nodes;
using Microsoft.Playwright;
using Xunit;
using static Microsoft.Playwright.Assertions;

namespace Exhibition.E2E;

[Collection("真实摄像头服务")]
public sealed class CameraWorkflowTests(CameraFixture fixture)
{
    [Fact(DisplayName = "主动发现未注册的多台摄像头，认证、通道、保存、解码、控制、拍照及断线恢复")]
    public async Task ActualProtocolWorkflow()
    {
        fixture.Device.Online = true;
        var previous = await fixture.Get("/camera/config");
        fixture.Device.Online = false;
        Assert.Empty((await fixture.Get("/camera/devices"))["devices"]!.AsArray());
        Assert.Equal(previous.ToJsonString(), (await fixture.Get("/camera/config")).ToJsonString());
        fixture.Device.Online = true;
        var found = await fixture.Get("/camera/devices");
        var devices = found["devices"]!.AsArray();
        Assert.Equal(2, devices.Count);
        Assert.All(devices, device => { Assert.Equal("onvif", (string?)device!["protocol"]); Assert.False((bool)device["registered"]!); });
        Assert.DoesNotContain(devices, device => ((string?)device!["servicePath"])?.Contains("invalid") == true);
        Assert.NotEmpty(fixture.Device.Probes);
        Assert.Equal(previous.ToJsonString(), (await fixture.Get("/camera/config")).ToJsonString());

        var config = new JsonObject { ["protocol"] = "onvif", ["address"] = "127.0.0.1", ["sipPort"] = 5060, ["deviceId"] = "", ["channelId"] = "", ["password"] = "wrong", ["onvifPort"] = fixture.Device.HttpPort, ["servicePath"] = "/onvif/device_service", ["username"] = VirtualCamera.Username, ["profileToken"] = "" };
        async Task<JsonObject> Test() => await fixture.Rpc("camera.config.test", new { config, revision = (long)previous["revision"]! });
        Assert.Contains("密码", (await Assert.ThrowsAsync<Exception>(Test)).Message);
        Assert.Equal(previous.ToJsonString(), (await fixture.Get("/camera/config")).ToJsonString());
        config["password"] = VirtualCamera.Password;
        var result = await Test();
        Assert.Equal(2, result["profiles"]!.AsArray().Count);
        Assert.Equal(previous.ToJsonString(), (await fixture.Get("/camera/config")).ToJsonString());
        // 令牌绑定全部输入；认证后改变通道不能绕过重新测试。
        config["profileToken"] = "second";
        await Assert.ThrowsAsync<Exception>(() => fixture.Rpc("camera.config.save", new { config, testToken = (string)result["testToken"]! }));
        var grant = await Test();
        await fixture.Rpc("camera.config.save", new { config, testToken = (string)grant["testToken"]! });
        await CameraFixture.AssertNoSidePorts();
        await CameraFixture.Eventually(async () => (bool)(await fixture.Rpc("camera.status"))["streaming"]!, "实际 RTSP 视频解码");
        var state = await fixture.Rpc("camera.status");
        Assert.True((long)state["decoded"]! > 0);
        fixture.AssertInstalledDecoder();
        Assert.True((bool)state["capabilities"]!["zoom"]!); Assert.True((bool)state["capabilities"]!["focus"]!);
        var capture = await fixture.Rpc("camera.capture");
        var jpeg = Convert.FromBase64String((string)capture["data"]!);
        Assert.Equal("image/jpeg", (string)capture["contentType"]!); Assert.True(jpeg.Length > 100); Assert.Equal(new byte[] { 255, 216 }, jpeg[..2]);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Report, "actual-rtsp-capture.jpg"), jpeg);
        foreach (var (axis, action) in new[] { ("zoom", "in"), ("zoom", "stop"), ("focus", "near"), ("focus", "stop") })
        { var command = await fixture.Rpc("camera.control", new { axis, action, speed = 80 }); Assert.True((bool)command["ok"]!); }
        Assert.Contains("ContinuousMove", fixture.Device.Operations); Assert.Contains("Move", fixture.Device.Operations); Assert.Contains("Stop", fixture.Device.Operations);
        var savedConfig = await fixture.Get("/camera/config"); Assert.Equal("", (string?)savedConfig["config"]!["password"]);
        Assert.DoesNotContain(VirtualCamera.Password, savedConfig.ToJsonString());
        await Assert.ThrowsAsync<Exception>(() => fixture.Rpc("camera.config.save", new { config, testToken = (string)grant["testToken"]! }));
        // 设备接受 TCP 但迟迟不回应 SOAP：生产请求必须超时，不能更改有效配置。
        fixture.Device.SoapResponseDelay = TimeSpan.FromSeconds(7);
        try
        {
            var timeout = await Assert.ThrowsAsync<Exception>(() => fixture.Rpc("camera.config.test", new { config, revision = (long)savedConfig["revision"]! }));
            Assert.Contains("无法连接摄像头服务", timeout.Message);
            Assert.Equal(savedConfig.ToJsonString(), (await fixture.Get("/camera/config")).ToJsonString());
            Assert.True((bool)(await fixture.Rpc("camera.status"))["streaming"]!);
        }
        finally { fixture.Device.SoapResponseDelay = TimeSpan.Zero; }
        var context = await fixture.Browser.NewContextAsync(new() { ViewportSize = new() { Width = 1194, Height = 834 }, HasTouch = true });
        await context.Tracing.StartAsync(new() { Screenshots = true, Snapshots = true });
        var page = await context.NewPageAsync();
        var sockets = new List<string>(); var sideRequests = new List<string>();
        page.WebSocket += (_, socket) => sockets.Add(socket.Url);
        page.Request += (_, request) => { if (System.Text.RegularExpressions.Regex.IsMatch(request.Url, @":142[12]/|/(?:camera|photo-preview|zoomify)/")) sideRequests.Add(request.Url); };
        try
        {
            await page.AddInitScriptAsync("localStorage.setItem('exhibition-connection-v2',JSON.stringify({ip:'127.0.0.1'}))");
            if (fixture.InstalledApp == null) await page.GotoAsync(fixture.Origin + "/camera?role=controller");
            else
            {
                await page.GotoAsync(fixture.Origin + "/?role=controller");
                await page.GetByRole(AriaRole.Button, new() { Name = "拍照", Exact = true }).ClickAsync();
                var display = fixture.NativeDisplay ?? throw new Exception("未连接到已安装的 Windows 展示窗口");
                await CameraFixture.Eventually(async () => await display.Locator(".camera-page").GetAttributeAsync("data-camera-mode") == "display", "Windows 窗口跟随控制端进入摄像头页面");
                await CameraFixture.Eventually(async () => await display.Locator(".camera-waiting").CountAsync() == 0, "Windows 原生 WebView2 摄像头画面收到真实帧");
                await display.EvaluateAsync("""
                () => {
                  const canvas = document.querySelector('.camera-canvas');
                  const gl = canvas?.getContext('webgl');
                  if (!canvas || !gl) throw new Error('原生预览未创建 WebGL 画布');
                  const original = gl.drawArrays.bind(gl);
                  const probe = { draws: 0, nonBlackPixels: 0, colors: [] };
                  gl.drawArrays = (...args) => {
                    original(...args);
                    const pixels = new Uint8Array(canvas.width * canvas.height * 4);
                    gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
                    const colors = new Set(); let nonBlackPixels = 0;
                    for (let i = 0; i < pixels.length; i += 4 * 61) {
                      if (pixels[i] + pixels[i + 1] + pixels[i + 2] > 45) nonBlackPixels++;
                      colors.add(`${pixels[i]},${pixels[i + 1]},${pixels[i + 2]}`);
                    }
                    probe.draws++; probe.nonBlackPixels = nonBlackPixels; probe.colors = [...colors];
                  };
                  window.__nativeCameraProbe = probe;
                }
                """);
                await CameraFixture.Eventually(async () => await display.EvaluateAsync<bool>("() => { const p = window.__nativeCameraProbe; return !!p && p.draws > 5 && p.nonBlackPixels > 80 && p.colors.length > 4; }"), "WebView2 原生画布持续显示非黑真实视频像素");
                var nativeEvidence = await display.EvaluateAsync<string>("() => JSON.stringify(window.__nativeCameraProbe)");
                await File.WriteAllTextAsync(Path.Combine(fixture.Report, "native-webview-camera-preview.json"), nativeEvidence);
                await display.ScreenshotAsync(new() { Path = Path.Combine(fixture.Report, "native-camera-preview.png") });
            }
            await Expect(page.Locator(".camera-remote-link")).ToHaveTextAsync("已连接");
            var pad = page.Locator(".camera-remote-pad");
            var moves = fixture.Device.Operations.Count(operation => operation == "ContinuousMove");
            await pad.FocusAsync(); await page.Keyboard.DownAsync("ArrowRight");
            await CameraFixture.Eventually(() => Task.FromResult(fixture.Device.Operations.Count(operation => operation == "ContinuousMove") > moves), "界面变倍指令到达真实协议设备");
            var stops = fixture.Device.Operations.Count(operation => operation == "Stop");
            await page.Keyboard.UpAsync("ArrowRight");
            await CameraFixture.Eventually(() => Task.FromResult(fixture.Device.Operations.Count(operation => operation == "Stop") > stops), "松开后设备停止");
            var bounds = (await pad.BoundingBoxAsync())!;
            var x = bounds.X + bounds.Width / 2; var y = bounds.Y + bounds.Height / 2;
            moves = fixture.Device.Operations.Count(operation => operation == "ContinuousMove");
            await page.Mouse.MoveAsync(x, y); await page.Mouse.DownAsync();
            await page.Mouse.MoveAsync(x + 120, y, new() { Steps = 6 });
            await CameraFixture.Eventually(() => Task.FromResult(fixture.Device.Operations.Count(operation => operation == "ContinuousMove") > moves), "指针拖动指令到达设备");
            stops = fixture.Device.Operations.Count(operation => operation == "Stop");
            await pad.DispatchEventAsync("pointercancel", new { pointerId = 1, pointerType = "mouse", buttons = 0 });
            await page.Mouse.UpAsync();
            await CameraFixture.Eventually(() => Task.FromResult(fixture.Device.Operations.Count(operation => operation == "Stop") > stops), "指针取消后设备停止");
            moves = fixture.Device.Operations.Count(operation => operation == "Move");
            await page.Keyboard.DownAsync("ArrowUp");
            await CameraFixture.Eventually(() => Task.FromResult(fixture.Device.Operations.Count(operation => operation == "Move") > moves), "界面焦点指令到达真实协议设备");
            stops = fixture.Device.Operations.Count(operation => operation == "Stop");
            await page.GetByRole(AriaRole.Heading, new() { Name = "拍照", Exact = true }).ClickAsync();
            await page.Keyboard.UpAsync("ArrowUp");
            await CameraFixture.Eventually(() => Task.FromResult(fixture.Device.Operations.Count(operation => operation == "Stop") > stops), "遥控区失焦停止");
            var touch = await context.NewCDPSessionAsync(page);
            moves = fixture.Device.Operations.Count(operation => operation == "ContinuousMove");
            await touch.SendAsync("Input.dispatchTouchEvent", new Dictionary<string, object> { ["type"] = "touchStart", ["touchPoints"] = new[] { new { x, y } } });
            await touch.SendAsync("Input.dispatchTouchEvent", new Dictionary<string, object> { ["type"] = "touchMove", ["touchPoints"] = new[] { new { x = x + 120, y } } });
            await CameraFixture.Eventually(() => Task.FromResult(fixture.Device.Operations.Count(operation => operation == "ContinuousMove") >= moves + 4), "真实触摸持有超过两秒持续变倍");
            stops = fixture.Device.Operations.Count(operation => operation == "Stop");
            await touch.SendAsync("Input.dispatchTouchEvent", new Dictionary<string, object> { ["type"] = "touchEnd", ["touchPoints"] = Array.Empty<object>() });
            await CameraFixture.Eventually(() => Task.FromResult(fixture.Device.Operations.Count(operation => operation == "Stop") > stops), "真实触摸释放停止");
            moves = fixture.Device.Operations.Count(operation => operation == "Move");
            await touch.SendAsync("Input.dispatchTouchEvent", new Dictionary<string, object> { ["type"] = "touchStart", ["touchPoints"] = new[] { new { x, y } } });
            await touch.SendAsync("Input.dispatchTouchEvent", new Dictionary<string, object> { ["type"] = "touchMove", ["touchPoints"] = new[] { new { x, y = y + 90 } } });
            await CameraFixture.Eventually(() => Task.FromResult(fixture.Device.Operations.Count(operation => operation == "Move") > moves), "真实触摸远焦操作");
            stops = fixture.Device.Operations.Count(operation => operation == "Stop");
            await touch.SendAsync("Input.dispatchTouchEvent", new Dictionary<string, object> { ["type"] = "touchEnd", ["touchPoints"] = Array.Empty<object>() });
            await CameraFixture.Eventually(() => Task.FromResult(fixture.Device.Operations.Count(operation => operation == "Stop") > stops), "远焦释放后设备停止，再模拟设备掉线");
            await touch.DetachAsync();
            fixture.Device.DisconnectStreams();
            await CameraFixture.Eventually(async () => !(bool)(await fixture.Rpc("camera.status"))["streaming"]!, "断线状态与帧过期");
            await Expect(page.Locator(".camera-remote-link")).Not.ToHaveTextAsync("已连接");
            if (fixture.NativeDisplay is { } offlineDisplay) await Expect(offlineDisplay.Locator(".camera-waiting")).ToBeVisibleAsync();
            await Assert.ThrowsAsync<Exception>(() => fixture.Rpc("camera.capture"));
            fixture.Device.Online = true;
            await CameraFixture.Eventually(async () => (bool)(await fixture.Rpc("camera.status"))["streaming"]!, "设备恢复后重新解码", 30);
            await Expect(page.Locator(".camera-remote-link")).ToHaveTextAsync("已连接");
            if (fixture.NativeDisplay is { } recoveredDisplay) await Expect(recoveredDisplay.Locator(".camera-waiting")).ToHaveCountAsync(0);
            var observer = await context.NewPageAsync();
            await observer.GotoAsync(fixture.Origin + "/camera?role=controller");
            await Expect(observer.Locator(".camera-remote")).ToBeVisibleAsync();
            await page.BringToFrontAsync();
            await page.GetByRole(AriaRole.Button, new() { Name = "拍照", Exact = true }).ClickAsync();
            await Expect(observer.GetByRole(AriaRole.Button, new() { Name = "返回拍照", Exact = true })).ToBeVisibleAsync();
            await Expect(page.GetByRole(AriaRole.Main, new() { Name = "照片编辑", Exact = true })).ToBeVisibleAsync();
            await Expect(page.Locator(".photo-editor-stage img")).ToBeVisibleAsync();
            await CameraFixture.Eventually(async () => await page.Locator(".photo-editor-stage img").EvaluateAsync<int>("image => image.naturalWidth") == 320, "真实拍照进入编辑页");
            // 浏览器不调用原生云服务；保留真实失败，不能用演示前景冒充云处理通过。
            await Expect(page.GetByRole(AriaRole.Alert)).ToContainTextAsync("照片处理服务不可用");
            await page.GetByRole(AriaRole.Button, new() { Name = "返回拍照", Exact = true }).ClickAsync();
            await page.Locator("ion-alert:visible button").Filter(new() { HasText = "继续编辑" }).ClickAsync();
            await Expect(page.Locator("ion-alert:visible")).ToHaveCountAsync(0);
            await Expect(page.Locator(".photo-editor-stage")).ToBeVisibleAsync();
            await observer.BringToFrontAsync();
            await observer.GetByRole(AriaRole.Button, new() { Name = "返回拍照", Exact = true }).ClickAsync();
            await observer.Locator("ion-alert:visible button").Filter(new() { HasText = "放弃照片" }).ClickAsync();
            await Expect(observer.Locator(".camera-remote")).ToBeVisibleAsync();
            await Expect(page.Locator(".camera-remote")).ToBeVisibleAsync();
            Assert.Single(sockets, url => new Uri(url).Port == 8787);
            Assert.Empty(sideRequests);
            await observer.CloseAsync();
            if (fixture.NativeDisplay is { } returnedDisplay)
            {
                await Expect(returnedDisplay.Locator(".camera-canvas")).ToBeVisibleAsync();
                await Expect(returnedDisplay.Locator(".camera-waiting")).ToHaveCountAsync(0);
            }
        }
        catch
        {
            try { await File.WriteAllTextAsync(Path.Combine(fixture.Report, "camera-workflow-failed.txt"), await page.Locator("body").InnerTextAsync(new() { Timeout = 5000 })); } catch { }
            try { await page.ScreenshotAsync(new() { Path = Path.Combine(fixture.Report, "camera-workflow-failed.png"), Timeout = 5000 }); } catch { }
            if (fixture.NativeDisplay is { IsClosed: false } display) await display.ScreenshotAsync(new() { Path = Path.Combine(fixture.Report, "native-camera-failed.png") });
            throw;
        }
        finally { await context.Tracing.StopAsync(new() { Path = Path.Combine(fixture.Report, "camera-workflow-trace.zip") }); await context.CloseAsync(); }
        // 切换到另一发现端点后重新测试并明确保存，旧配置不能继续作为当前设备。
        var beforeSwitch = await fixture.Get("/camera/config");
        config["servicePath"] = "/onvif/second";
        var switchGrant = await fixture.Rpc("camera.config.test", new { config, revision = (long)beforeSwitch["revision"]! });
        Assert.Equal(beforeSwitch.ToJsonString(), (await fixture.Get("/camera/config")).ToJsonString());
        await fixture.Rpc("camera.config.save", new { config, testToken = (string)switchGrant["testToken"]! });
        Assert.Equal("/onvif/second", (string?)(await fixture.Get("/camera/config"))["config"]!["servicePath"]);
        await CameraFixture.Eventually(async () => (bool)(await fixture.Rpc("camera.status"))["streaming"]!, "切换设备后实际解码", 30);
        var persisted = (await fixture.Get("/camera/config")).ToJsonString();
        await fixture.RestartService();
        Assert.Equal(persisted, (await fixture.Get("/camera/config")).ToJsonString());
        await CameraFixture.Eventually(async () => (bool)(await fixture.Rpc("camera.status"))["streaming"]!, "重启从已保存配置恢复真实取流", 30);
        fixture.AssertInstalledDecoder();
    }

    [Theory(DisplayName = "平板设置无自述、主操作完整可见，搜索结果可选择且不自动保存")]
    [InlineData(1194, 834)]
    [InlineData(1024, 768)]
    public async Task TabletSettings(int width, int height)
    {
        fixture.Device.Online = true;
        var context = await fixture.Browser.NewContextAsync(new() { ViewportSize = new() { Width = width, Height = height }, DeviceScaleFactor = 1, HasTouch = true, IsMobile = true });
        await context.Tracing.StartAsync(new() { Screenshots = true, Snapshots = true });
        var page = await context.NewPageAsync(); var errors = new List<string>(); page.PageError += (_, error) => errors.Add(error);
        try
        {
            await page.AddInitScriptAsync("localStorage.setItem('exhibition-connection-v2',JSON.stringify({ip:'127.0.0.1'}))");
            await page.GotoAsync(fixture.Origin + "/settings?role=controller");
            await page.Locator("ion-segment-button[value=camera]").ClickAsync();
            var settings = page.GetByRole(AriaRole.Region, new() { Name = "摄像头设置", Exact = true });
            await Expect(settings.GetByRole(AriaRole.Textbox, new() { Name = "摄像头地址", Exact = true })).ToBeEnabledAsync();
            await Expect(settings.Locator(".camera-settings-hint")).ToHaveCountAsync(0);
            var text = await settings.InnerTextAsync();
            foreach (var forbidden in new[] { "向本平台注册", "不是扫描", "只有点击", "草稿尚未", "示例", "实现原理", "界面预览" }) Assert.DoesNotContain(forbidden, text);
            foreach (var label in new[] { "搜索摄像头", "测试连接", "保存摄像头配置" })
            {
                var button = settings.GetByRole(AriaRole.Button, new() { Name = label, Exact = true });
                await Expect(button).ToBeInViewportAsync();
                var bounds = (await button.BoundingBoxAsync())!; Assert.True(bounds.Y + bounds.Height <= height);
            }
            var before = (await fixture.Get("/camera/config")).ToJsonString();
            fixture.Device.Online = false;
            await settings.GetByRole(AriaRole.Button, new() { Name = "搜索摄像头", Exact = true }).ClickAsync();
            var modal = page.Locator("ion-modal");
            await Expect(modal.GetByText("搜索中…", new() { Exact = true })).ToBeVisibleAsync();
            await modal.GetByRole(AriaRole.Button, new() { Name = "关闭", Exact = true }).ClickAsync();
            await Expect(page.Locator("ion-modal:visible")).ToHaveCountAsync(0);
            // 关闭会取消控制端请求；Windows 已发出的三秒发现窗口可以自然结束。
            await CameraFixture.Eventually(async () => { try { await fixture.Rpc("camera.devices"); return true; } catch (Exception error) when (error.Message.Contains("搜索")) { return false; } }, "取消后搜索服务释放");
            await settings.GetByRole(AriaRole.Button, new() { Name = "搜索摄像头", Exact = true }).ClickAsync();
            await Expect(modal.GetByText("未找到摄像头", new() { Exact = true })).ToBeVisibleAsync(new() { Timeout = 15000 });
            Assert.Equal(before, (await fixture.Get("/camera/config")).ToJsonString());
            await modal.GetByRole(AriaRole.Button, new() { Name = "关闭", Exact = true }).ClickAsync();
            await Expect(page.Locator("ion-modal:visible")).ToHaveCountAsync(0);
            fixture.Device.Online = true;
            await settings.GetByRole(AriaRole.Button, new() { Name = "搜索摄像头", Exact = true }).ClickAsync();
            await Expect(modal.GetByText("前门摄像头", new() { Exact = true })).ToBeVisibleAsync(new() { Timeout = 15000 });
            await Expect(modal.GetByText("大厅摄像头", new() { Exact = true })).ToBeVisibleAsync();
            await modal.GetByText("大厅摄像头", new() { Exact = true }).ClickAsync();
            await Expect(page.Locator("ion-modal:visible")).ToHaveCountAsync(0);
            await Expect(settings.GetByRole(AriaRole.Textbox, new() { Name = "摄像头地址", Exact = true })).ToHaveValueAsync("127.0.0.1");
            Assert.Equal(before, (await fixture.Get("/camera/config")).ToJsonString());
            await Expect(settings.GetByRole(AriaRole.Button, new() { Name = "保存摄像头配置", Exact = true })).ToBeDisabledAsync();
            if (width == 1194)
            {
                await settings.GetByRole(AriaRole.Textbox, new() { Name = "用户名", Exact = true }).FillAsync(VirtualCamera.Username);
                await settings.GetByLabel("密码", new() { Exact = true }).FillAsync("wrong");
                await settings.GetByRole(AriaRole.Button, new() { Name = "测试连接", Exact = true }).ClickAsync();
                await Expect(settings.GetByRole(AriaRole.Alert)).ToContainTextAsync("密码");
                Assert.Equal(before, (await fixture.Get("/camera/config")).ToJsonString());
                await settings.GetByLabel("密码", new() { Exact = true }).FillAsync(VirtualCamera.Password);
                await settings.GetByRole(AriaRole.Button, new() { Name = "测试连接", Exact = true }).ClickAsync();
                await Expect(settings.GetByRole(AriaRole.Status)).ToHaveTextAsync("连接成功", new() { Timeout = 40000 });
                await settings.Locator("ion-select").Filter(new() { HasText = "视频通道" }).ClickAsync();
                await page.GetByRole(AriaRole.Radio, new() { Name = "second", Exact = true }).ClickAsync();
                await Expect(page.Locator("ion-popover:visible")).ToHaveCountAsync(0);
                var save = settings.GetByRole(AriaRole.Button, new() { Name = "保存摄像头配置", Exact = true });
                await Expect(save).ToBeDisabledAsync();
                await settings.GetByRole(AriaRole.Button, new() { Name = "测试连接", Exact = true }).ClickAsync();
                await Expect(settings.GetByRole(AriaRole.Status)).ToHaveTextAsync("连接成功", new() { Timeout = 40000 });
                Assert.Equal(before, (await fixture.Get("/camera/config")).ToJsonString());
                await save.ClickAsync();
                await Expect(settings.GetByRole(AriaRole.Status)).ToHaveTextAsync("已保存");
                Assert.Equal("second", (string?)(await fixture.Get("/camera/config"))["config"]!["profileToken"]);
                await CameraFixture.Eventually(async () => (bool)(await fixture.Rpc("camera.status"))["streaming"]!, "界面保存后真实出帧");
            }
            Assert.Empty(errors);
        }
        catch { try { await page.ScreenshotAsync(new() { Path = Path.Combine(fixture.Report, $"settings-{width}-failed.png"), Timeout = 5000 }); } catch { } throw; }
        finally { await context.Tracing.StopAsync(new() { Path = Path.Combine(fixture.Report, $"settings-{width}-trace.zip") }); await context.CloseAsync(); }
    }
}
