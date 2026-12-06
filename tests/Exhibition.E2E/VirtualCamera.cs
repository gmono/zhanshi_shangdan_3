using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Xml.Linq;

namespace Exhibition.E2E;

// 独立协议设备：接收真正的组播 Probe，校验 WS-Security，提供 RTSP/TCP H264。
// 不拦截应用 HTTP 请求，不向平台 REGISTER，不向应用注入解码帧。
public sealed class VirtualCamera : IAsyncDisposable
{
    private readonly CancellationTokenSource stop = new();
    private readonly TcpListener http = new(IPAddress.Loopback, 0);
    private readonly TcpListener rtsp = new(IPAddress.Loopback, 0);
    private readonly List<Task> connections = [];
    private readonly ConcurrentBag<TcpClient> rtspClients = [];
    private UdpClient? discovery;
    private Task? multicastTask;
    private Task? httpTask;
    private Task? rtspTask;
    private List<List<byte[]>> frames = [];
    public ConcurrentQueue<string> Operations { get; } = new();
    public ConcurrentQueue<string> Probes { get; } = new();
    public ConcurrentQueue<string> ProbeInterfaces { get; } = new();
    public int HttpPort => ((IPEndPoint)http.LocalEndpoint).Port;
    public bool Online { get; set; } = true;
    public TimeSpan SoapResponseDelay { get; set; }
    public const string Username = "operator";
    public const string Password = "camera123";
    private string DeviceUrl => $"http://127.0.0.1:{HttpPort}/onvif/device_service";

    public async Task StartAsync(string report)
    {
        http.Start(); rtsp.Start();
        var video = Path.Combine(report, "virtual-camera.h264");
        var preparedVideo = Environment.GetEnvironmentVariable("E2E_CAMERA_VIDEO");
        if (preparedVideo != null) File.Copy(preparedVideo, video, overwrite: true);
        else
        {
        var args = new[] { "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=10", "-t", "1", "-c:v", "libx264", "-threads", "1", "-preset", "ultrafast", "-tune", "zerolatency", "-x264-params", "aud=1:repeat-headers=1:keyint=10", "-f", "h264", "-y", video };
        var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("FFMPEG_BIN") ?? "ffmpeg") { RedirectStandardError = true };
        foreach (var arg in args) start.ArgumentList.Add(arg);
        using (var process = Process.Start(start)!) { var error = await process.StandardError.ReadToEndAsync(); await process.WaitForExitAsync(); if (process.ExitCode != 0) throw new Exception(error); }
        }
        var data = await File.ReadAllBytesAsync(video);
        var nalus = new List<byte[]>();
        var begins = new List<(int Start, int Data)>();
        for (var index = 0; index + 3 < data.Length; index++)
        {
            var prefix = data[index] == 0 && data[index + 1] == 0 ? data[index + 2] == 1 ? 3 : data[index + 2] == 0 && data[index + 3] == 1 ? 4 : 0 : 0;
            if (prefix == 0) continue; begins.Add((index, index + prefix)); index += prefix - 1;
        }
        for (var index = 0; index < begins.Count; index++) nalus.Add(data[begins[index].Data..(index + 1 < begins.Count ? begins[index + 1].Start : data.Length)]);
        foreach (var nalu in nalus) { if ((nalu[0] & 31) == 9) frames.Add([]); if (frames.Count == 0) frames.Add([]); frames[^1].Add(nalu); }
        discovery = new UdpClient(AddressFamily.InterNetwork);
        discovery.Client.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.ReuseAddress, true);
        discovery.Client.Bind(new IPEndPoint(IPAddress.Any, 3702));
        foreach (var address in System.Net.NetworkInformation.NetworkInterface.GetAllNetworkInterfaces().SelectMany(adapter => adapter.GetIPProperties().UnicastAddresses).Select(address => address.Address).Where(address => address.AddressFamily == AddressFamily.InterNetwork).Distinct())
            try { discovery.JoinMulticastGroup(IPAddress.Parse("239.255.255.250"), address); } catch (SocketException) { }
        multicastTask = DiscoveryLoop();
        httpTask = AcceptLoop(http, HandleSoap);
        rtspTask = AcceptLoop(rtsp, HandleRtsp);
    }
    private async Task DiscoveryLoop()
    {
        while (!stop.IsCancellationRequested)
        {
            var packet = await discovery!.ReceiveAsync(stop.Token);
            if (!Online) continue;
            var root = XDocument.Parse(Encoding.UTF8.GetString(packet.Buffer));
            var id = root.Descendants().FirstOrDefault(element => element.Name.LocalName == "MessageID")?.Value;
            if (id == null) continue;
            Probes.Enqueue(id);
            ProbeInterfaces.Enqueue(packet.RemoteEndPoint.Address.ToString());
            // 两台设备、重复响应和错误关联响应，用于验证多结果、去重与关联过滤。
            foreach (var item in new[] { ("前门摄像头", "/onvif/device_service", id), ("大厅摄像头", "/onvif/second", id), ("前门摄像头", "/onvif/device_service", id), ("无效关联", "/onvif/invalid", "urn:wrong") })
            {
                var response = $"<s:Envelope xmlns:s=\"http://www.w3.org/2003/05/soap-envelope\" xmlns:a=\"http://schemas.xmlsoap.org/ws/2004/08/addressing\" xmlns:d=\"http://schemas.xmlsoap.org/ws/2005/04/discovery\"><s:Header><a:RelatesTo>{idFor(item.Item3)}</a:RelatesTo></s:Header><s:Body><d:ProbeMatches><d:ProbeMatch><d:Scopes>onvif://www.onvif.org/name/{Uri.EscapeDataString(item.Item1)}</d:Scopes><d:XAddrs>http://127.0.0.1:{HttpPort}{item.Item2}</d:XAddrs></d:ProbeMatch></d:ProbeMatches></s:Body></s:Envelope>";
                await discovery.SendAsync(Encoding.UTF8.GetBytes(response), packet.RemoteEndPoint, stop.Token);
            }
        }
        static string idFor(string value) => System.Security.SecurityElement.Escape(value)!;
    }
    private async Task AcceptLoop(TcpListener listener, Func<TcpClient, Task> handler)
    {
        while (!stop.IsCancellationRequested)
        {
            var client = await listener.AcceptTcpClientAsync(stop.Token);
            lock (connections) connections.Add(Task.Run(async () => { using (client) await handler(client); }));
        }
    }
    private sealed record Request(string Method, string Target, Dictionary<string, string> Headers, byte[] Body);
    private async Task<Request?> ReadRequest(NetworkStream stream)
    {
        var header = new List<byte>(); var one = new byte[1];
        while (header.Count < 65536)
        {
            var read = await stream.ReadAsync(one, stop.Token); if (read == 0) return null;
            if (header.Count == 0 && one[0] == 36) { var prefix = new byte[3]; await stream.ReadExactlyAsync(prefix, stop.Token); var skip = new byte[BinaryPrimitives.ReadUInt16BigEndian(prefix.AsSpan(1))]; await stream.ReadExactlyAsync(skip, stop.Token); continue; }
            header.Add(one[0]);
            if (header.Count >= 4 && header[^4] == 13 && header[^3] == 10 && header[^2] == 13 && header[^1] == 10) break;
        }
        var lines = Encoding.ASCII.GetString(header.ToArray()).Split("\r\n");
        var first = lines[0].Split(' ');
        var headers = lines.Skip(1).Where(line => line.Contains(':')).Select(line => line.Split(':', 2)).ToDictionary(pair => pair[0], pair => pair[1].Trim(), StringComparer.OrdinalIgnoreCase);
        var size = headers.TryGetValue("Content-Length", out var length) ? int.Parse(length) : 0;
        if (size > 1024 * 1024) throw new Exception("测试请求过大");
        var body = new byte[size]; await stream.ReadExactlyAsync(body, stop.Token);
        return new(first[0], first[1], headers, body);
    }
    private async Task HandleSoap(TcpClient client)
    {
        var stream = client.GetStream(); var request = await ReadRequest(stream); if (request == null) return;
        if (!Online) return;
        if (SoapResponseDelay > TimeSpan.Zero) await Task.Delay(SoapResponseDelay, stop.Token);
        var root = XDocument.Parse(Encoding.UTF8.GetString(request.Body));
        string Value(string name) => root.Descendants().FirstOrDefault(element => element.Name.LocalName == name)?.Value ?? "";
        var operation = root.Descendants().First(element => element.Name.LocalName == "Body").Elements().Single().Name.LocalName;
        Operations.Enqueue(operation);
        var valid = false;
        try
        {
            var nonce = Convert.FromBase64String(Value("Nonce")); var created = Encoding.UTF8.GetBytes(Value("Created"));
            var digest = SHA1.HashData([.. nonce, .. created, .. Encoding.UTF8.GetBytes(Password)]);
            valid = Value("Username") == Username && CryptographicOperations.FixedTimeEquals(digest, Convert.FromBase64String(Value("Password"))) && Math.Abs((DateTimeOffset.UtcNow - DateTimeOffset.Parse(Value("Created"))).TotalSeconds) < 60;
        }
        catch (FormatException) { }
        if (!valid) { await WriteHttp(stream, 401, ""); return; }
        var token = Value("ProfileToken");
        var payload = operation switch
        {
            "GetCapabilities" => $"<t:Capabilities><tt:Media><tt:XAddr>{DeviceUrl}</tt:XAddr></tt:Media><tt:PTZ><tt:XAddr>{DeviceUrl}</tt:XAddr></tt:PTZ><tt:Imaging><tt:XAddr>{DeviceUrl}</tt:XAddr></tt:Imaging></t:Capabilities>",
            "GetProfiles" => string.Join("", new[] { "main", "second" }.Select(profile => $"<t:Profiles token=\"{profile}\"><tt:Name>{profile}</tt:Name><tt:VideoSourceConfiguration><tt:SourceToken>source1</tt:SourceToken></tt:VideoSourceConfiguration><tt:VideoEncoderConfiguration><tt:Resolution><tt:Width>320</tt:Width><tt:Height>240</tt:Height></tt:Resolution></tt:VideoEncoderConfiguration><tt:PTZConfiguration token=\"ptz1\"/></t:Profiles>")),
            "GetStreamUri" when token is "main" or "second" => $"<t:MediaUri><tt:Uri>rtsp://127.0.0.1:{((IPEndPoint)rtsp.LocalEndpoint).Port}/{token}</tt:Uri></t:MediaUri>",
            "GetConfigurationOptions" => "<t:PTZConfigurationOptions><tt:Spaces><tt:ContinuousZoomVelocitySpace><tt:XRange><tt:Min>-1</tt:Min><tt:Max>1</tt:Max></tt:XRange></tt:ContinuousZoomVelocitySpace></tt:Spaces></t:PTZConfigurationOptions>",
            "GetMoveOptions" => "<t:MoveOptions><tt:Continuous><tt:Speed><tt:Min>-1</tt:Min><tt:Max>1</tt:Max></tt:Speed></tt:Continuous></t:MoveOptions>",
            "ContinuousMove" or "Move" or "Stop" => "",
            _ => throw new Exception($"未预期 SOAP 操作：{operation}")
        };
        await WriteHttp(stream, 200, $"<s:Envelope xmlns:s=\"http://www.w3.org/2003/05/soap-envelope\" xmlns:t=\"urn:test\" xmlns:tt=\"http://www.onvif.org/ver10/schema\"><s:Body><t:{operation}Response>{payload}</t:{operation}Response></s:Body></s:Envelope>");
    }
    private async Task WriteHttp(NetworkStream stream, int status, string body)
    {
        var bytes = Encoding.UTF8.GetBytes(body);
        await stream.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 {status} {(status == 200 ? "OK" : "Unauthorized")}\r\nContent-Type: application/soap+xml\r\nContent-Length: {bytes.Length}\r\nConnection: close\r\n\r\n"), stop.Token);
        await stream.WriteAsync(bytes, stop.Token);
    }
    private async Task HandleRtsp(TcpClient client)
    {
        rtspClients.Add(client);
        var stream = client.GetStream(); var write = new SemaphoreSlim(1); Task? playback = null;
        try
        {
            while (!stop.IsCancellationRequested && Online)
            {
                var request = await ReadRequest(stream); if (request == null) break;
                var authorized = request.Headers.GetValueOrDefault("Authorization") == "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes($"{Username}:{Password}"));
                var extra = ""; var body = ""; var status = 200;
                if (!authorized) { status = 401; extra = "WWW-Authenticate: Basic realm=\"VirtualCamera\"\r\n"; }
                else switch (request.Method)
                {
                    case "OPTIONS": extra = "Public: OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN, GET_PARAMETER\r\n"; break;
                    case "DESCRIBE":
                        var sps = frames.SelectMany(frame => frame).First(nalu => (nalu[0] & 31) == 7);
                        var pps = frames.SelectMany(frame => frame).First(nalu => (nalu[0] & 31) == 8);
                        body = $"v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=VirtualCamera\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\na=fmtp:96 packetization-mode=1;sprop-parameter-sets={Convert.ToBase64String(sps)},{Convert.ToBase64String(pps)}\r\na=control:trackID=0\r\n";
                        extra = $"Content-Type: application/sdp\r\nContent-Base: {request.Target.TrimEnd('/')}/\r\n"; break;
                    case "SETUP": extra = "Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\nSession: camera-test\r\n"; break;
                    case "PLAY": extra = "Session: camera-test\r\nRange: npt=0.000-\r\n"; break;
                    case "GET_PARAMETER": break;
                    case "TEARDOWN": break;
                    default: status = 400; break;
                }
                await write.WaitAsync(stop.Token);
                try { await stream.WriteAsync(Encoding.ASCII.GetBytes($"RTSP/1.0 {status} {(status == 200 ? "OK" : "Unauthorized")}\r\nCSeq: {request.Headers.GetValueOrDefault("CSeq", "1")}\r\n{extra}Content-Length: {Encoding.UTF8.GetByteCount(body)}\r\n\r\n{body}"), stop.Token); }
                finally { write.Release(); }
                if (authorized && request.Method == "PLAY" && playback == null) playback = SendFrames(stream, write);
                if (request.Method == "TEARDOWN") break;
            }
        }
        catch (Exception error) when (error is IOException or SocketException or OperationCanceledException or ObjectDisposedException) { }
        finally { client.Close(); if (playback != null) try { await playback; } catch (Exception error) when (error is IOException or SocketException or OperationCanceledException or ObjectDisposedException) { } }
    }
    private async Task SendFrames(NetworkStream stream, SemaphoreSlim write)
    {
        ushort sequence = 0; uint timestamp = 0;
        while (!stop.IsCancellationRequested && Online)
        {
            foreach (var frame in frames)
            {
                for (var index = 0; index < frame.Count; index++)
                {
                    var nalu = frame[index];
                    for (var offset = nalu.Length <= 1200 ? 0 : 1; offset < nalu.Length;)
                    {
                        var fragmented = nalu.Length > 1200; var size = fragmented ? Math.Min(1198, nalu.Length - offset) : nalu.Length;
                        var last = offset + size >= nalu.Length;
                        var payload = fragmented ? new byte[size + 2] : nalu;
                        if (fragmented) { payload[0] = (byte)((nalu[0] & 0xE0) | 28); payload[1] = (byte)((nalu[0] & 31) | (offset == 1 ? 128 : 0) | (last ? 64 : 0)); nalu.AsSpan(offset, size).CopyTo(payload.AsSpan(2)); }
                        var packet = new byte[4 + 12 + payload.Length]; packet[0] = 36;
                        BinaryPrimitives.WriteUInt16BigEndian(packet.AsSpan(2), (ushort)(12 + payload.Length));
                        packet[4] = 128; packet[5] = (byte)(96 | (last && index == frame.Count - 1 ? 128 : 0));
                        BinaryPrimitives.WriteUInt16BigEndian(packet.AsSpan(6), sequence++); BinaryPrimitives.WriteUInt32BigEndian(packet.AsSpan(8), timestamp); BinaryPrimitives.WriteUInt32BigEndian(packet.AsSpan(12), 42);
                        payload.CopyTo(packet, 16);
                        await write.WaitAsync(stop.Token); try { await stream.WriteAsync(packet, stop.Token); } finally { write.Release(); }
                        offset += size; if (!fragmented) break;
                    }
                }
                timestamp += 9000; await Task.Delay(100, stop.Token);
            }
        }
    }
    public void DisconnectStreams() { Online = false; foreach (var client in rtspClients) client.Close(); }
    public async ValueTask DisposeAsync()
    {
        stop.Cancel(); discovery?.Dispose(); http.Stop(); rtsp.Stop(); foreach (var client in rtspClients) client.Close();
        Task[] pending; lock (connections) pending = connections.ToArray();
        foreach (var task in new[] { multicastTask, httpTask, rtspTask }.OfType<Task>().Concat(pending))
            try { await task.WaitAsync(TimeSpan.FromSeconds(5)); } catch (Exception error) when (error is OperationCanceledException or SocketException or ObjectDisposedException or TimeoutException or IOException) { }
        stop.Dispose();
    }
}
