//! GB/T 28181 platform (UAS), H.264 decode and camera control.
//!
//! The Windows exhibit machine is the SIP platform; the camera registers to
//! it and streams RTP/PS after INVITE. NAL units are decoded with FFmpeg to
//! YUV420p. The decoded frames are kept in `latest` for the WebView2 shared
//! buffer writer (Windows) and exposed through a status endpoint for the
//! tablet controls.

#![cfg(not(target_os = "ios"))]

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;

use axum::{body::to_bytes, extract::State, http::StatusCode, response::IntoResponse, Json};
use base64::{engine::general_purpose::STANDARD, Engine};
use gb28181_rs::ps;
use gb28181_rs::sip::{parse_digest_auth, SipMessage, SipMethod, SipStatusCode};
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UdpSocket;
use tokio::process::Command as ProcessCommand;
use tokio::sync::{broadcast, mpsc, oneshot};

#[path = "camera_settings.rs"]
mod settings;
#[path = "camera_onvif.rs"]
mod onvif;
#[path = "final_preview.rs"]
mod final_preview;
static SERVICE: OnceLock<Arc<CameraService>> = OnceLock::new();
const SSRC: u32 = 0x4d3d;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CameraConfig {
    pub protocol: String,
    pub onvif_port: u16,
    pub onvif_tls: bool,
    pub service_path: String,
    pub username: String,
    pub onvif: onvif::Session,
    pub enabled: bool,
    pub revision: u64,
    pub sip_bind: String,
    pub local_ip: String,
    pub platform_id: String,
    pub platform_domain: String,
    pub password: String,
    pub device_id: String,
    pub channel_id: String,
    pub camera_address: String,
    pub camera_port: u16,
    pub width: u32,
    pub height: u32,
    pub ffmpeg: String,
    pub control_bind: String,
}

impl Default for CameraConfig {
    fn default() -> Self {
        Self {
            protocol: "gb28181".into(), onvif_port: 80, onvif_tls:false, service_path: "/onvif/device_service".into(), username: String::new(), onvif: onvif::Session::default(),
            enabled: false,
            revision: 0,
            sip_bind: "0.0.0.0:5060".into(),
            local_ip: String::new(),
            platform_id: "34020000002000000001".into(),
            platform_domain: "3402000000".into(),
            password: "12345678".into(),
            device_id: "34020000001320000001".into(),
            channel_id: "34020000001320000001".into(),
            camera_address: String::new(),
            camera_port: 5060,
            width: 1280,
            height: 720,
            ffmpeg: String::new(),
            control_bind: "0.0.0.0:1422".into(),
        }
    }
}

impl CameraConfig {
    fn load(root: &Path) -> Result<Self, String> {
        let path = root.join("camera.json");
        if !path.is_file() {
            return Ok(Self::default());
        }
        let text = std::fs::read_to_string(&path).map_err(|error| format!("读取相机配置失败 {}：{error}", path.display()))?;
        let config: Self = serde_json::from_str(&text).map_err(|error| format!("相机配置不合法 {}：{error}", path.display()))?;
        config.validate_dimensions()?;
        Ok(config)
    }

    fn validate_dimensions(&self) -> Result<(), String> {
        if self.width == 0 || self.height == 0 || self.width % 2 != 0 || self.height % 2 != 0 {
            return Err("相机配置宽高必须是正偶数".into());
        }
        Ok(())
    }

    fn ffmpeg_path(&self) -> std::io::Result<PathBuf> {
        #[cfg(target_os = "windows")]
        {
            // 发布版只使用安装目录内的组件，不读取 PATH 或旧配置里的外部程序路径。
            let path = std::env::current_exe()?.with_file_name("tools").join("ffmpeg/bin/ffmpeg.exe");
            if !path.is_file() {
                return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "安装目录缺少相机处理组件，请重新安装"));
            }
            Ok(path)
        }
        #[cfg(not(target_os = "windows"))]
        {
            Ok(if self.ffmpeg.is_empty() { PathBuf::from("ffmpeg") } else { PathBuf::from(&self.ffmpeg) })
        }
    }

    fn ffmpeg_command(&self) -> std::io::Result<ProcessCommand> {
        let mut command = ProcessCommand::new(self.ffmpeg_path()?);
        command.kill_on_drop(true);
        #[cfg(target_os = "windows")]
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW，拍照和解码不弹出控制台。
        Ok(command)
    }
}

#[derive(Default)]
struct CameraStatus {
    registered: bool,
    streaming: bool,
    frames: u64,
    decoded: u64,
    error: String,
}

struct CameraFrame { bytes: Vec<u8>, width: u32, height: u32, revision: u64, decoded_at: std::time::Instant }

pub struct CameraService {
    config: Arc<RwLock<CameraConfig>>,
    root: PathBuf,
    command: mpsc::Sender<ControlRequest>,
    control_owners: tokio::sync::Mutex<[Option<u64>; 2]>,
    status: Arc<Mutex<CameraStatus>>,
    latest: Arc<Mutex<Option<CameraFrame>>>,
    sip: Arc<UdpSocket>,
    settings: settings::Settings,
}

impl CameraService {
    pub fn latest_frame(&self) -> Option<Vec<u8>> {
        let revision = self.config_snapshot().revision;
        self.latest.lock().ok()?.as_ref().filter(|frame| frame.revision == revision && frame.decoded_at.elapsed() < Duration::from_secs(2)).map(|frame| frame.bytes.clone())
    }
    pub fn dimensions(&self) -> (u32, u32) {
        let config = self.config.read().unwrap_or_else(|p| p.into_inner());
        (config.width, config.height)
    }
    fn config_snapshot(&self) -> CameraConfig {
        self.config.read().unwrap_or_else(|p| p.into_inner()).clone()
    }
    pub fn status(&self) -> Value {
        let config = self.config_snapshot();
        let fresh = self.latest.lock().unwrap_or_else(|p| p.into_inner()).as_ref().is_some_and(|frame| frame.revision == config.revision && frame.decoded_at.elapsed() < Duration::from_secs(2));
        let status = self.status.lock().unwrap_or_else(|p| p.into_inner());
        json!({
            "registered": status.registered,
            "streaming": fresh,
            "connected": fresh,
            "error": status.error,
            "capabilities": {"zoom": if config.protocol == "onvif" {config.onvif.zoom} else {true}, "focus": if config.protocol == "onvif" {config.onvif.focus} else {true}},
            "frames": status.frames,
            "decoded": status.decoded,
            "width": config.width,
            "height": config.height,
            "enabled": config.enabled,
            "cameraAddress": config.camera_address,
            "cameraPort": config.camera_port,
            "deviceId": config.device_id,
            "channelId": config.channel_id,
            "revision": config.revision
        })
    }
}

#[derive(Clone, Copy, Debug)]
enum Command {
    Focus { near: bool, speed: u8 },
    Zoom { inside: bool, speed: u8 },
    StopFocus,
    StopZoom,
}
struct ControlRequest {
    axis: String,
    action: String,
    speed: u8,
    command: Command,
    response: oneshot::Sender<Result<(), String>>,
}

pub fn service() -> Option<Arc<CameraService>> { SERVICE.get().cloned() }

pub async fn rpc(owner: u64, method: &str, params: Value) -> Result<Value, String> {
    if method == "photo.publish" { return final_preview::publish(params); }
    if method == "photo.read" { return final_preview::read(params); }
    let service = service().ok_or_else(|| "Windows 相机服务未启动".to_string())?;
    match method {
        "camera.status" => Ok(service.status()),
        "camera.config.read" => rpc_json(settings::read_config(State(service)).await).await,
        "camera.devices" => rpc_json(settings::discover(State(service)).await).await,
        "camera.config.test" => rpc_json(settings::test_connection(State(service), Json(serde_json::from_value(params).map_err(|_| "相机测试参数无效")?)).await).await,
        "camera.config.save" => rpc_json(settings::save_config(State(service), Json(serde_json::from_value(params).map_err(|_| "相机保存参数无效")?)).await).await,
        "camera.control" => {
            let axis = params.get("axis").and_then(Value::as_str).ok_or("相机控制轴无效")?;
            let action = params.get("action").and_then(Value::as_str).ok_or("相机控制动作无效")?;
            let speed = params.get("speed").and_then(Value::as_u64).map(|value| value.clamp(1, 255) as u8).unwrap_or(64);
            let index = match axis { "zoom" => 0, "focus" => 1, _ => return Err("相机控制轴无效".into()) };
            let mut owners = service.control_owners.lock().await;
            if action != "stop" { owners[index] = Some(owner); }
            control(service.clone(), axis, action, speed).await?;
            if action == "stop" { owners[index] = None; }
            Ok(json!({"ok":true}))
        }
        "camera.capture" => {
            let jpeg = capture_jpeg(&service).await?;
            Ok(json!({"contentType":"image/jpeg","data":STANDARD.encode(jpeg)}))
        }
        _ => Err("未知的 Windows RPC 方法".into()),
    }
}

// 断线只停止该连接最后操作的轴，不能停止其他平板随后接管的操作。
pub async fn stop_controls(owner: u64) {
    let Some(service) = service() else { return; };
    let mut owners = service.control_owners.lock().await;
    for (index, axis) in ["zoom", "focus"].iter().enumerate() {
        if owners[index] != Some(owner) { continue; }
        let _ = control(service.clone(), axis, "stop", 64).await;
        owners[index] = None;
    }
}

async fn rpc_json(response: impl IntoResponse) -> Result<Value, String> {
    let response = response.into_response();
    let status = response.status();
    let body = to_bytes(response.into_body(), 8 * 1024 * 1024).await.map_err(|_| "Windows RPC 响应读取失败".to_string())?;
    let value: Value = serde_json::from_slice(&body).map_err(|_| "Windows RPC 响应格式无效".to_string())?;
    if status.is_success() { Ok(value) }
    else { Err(value.get("message").and_then(Value::as_str).unwrap_or("Windows 相机请求失败").to_owned()) }
}

async fn control(service: Arc<CameraService>, axis: &str, action: &str, speed: u8) -> Result<(), String> {
    let config = service.config_snapshot();
    if !config.enabled { return Err("摄像头未连接".into()); }
    let command = match (axis, action) {
        ("focus", "near") => Command::Focus { near: true, speed },
        ("focus", "far") => Command::Focus { near: false, speed },
        ("focus", "stop") => Command::StopFocus,
        ("zoom", "in") => Command::Zoom { inside: true, speed },
        ("zoom", "out") => Command::Zoom { inside: false, speed },
        ("zoom", "stop") => Command::StopZoom,
        ("focus", _) => return Err("action 必须是 near、far 或 stop".into()),
        ("zoom", _) => return Err("action 必须是 in、out 或 stop".into()),
        _ => return Err("相机控制轴无效".into()),
    };
    if config.protocol == "onvif" {
        if axis == "zoom" && !config.onvif.zoom { return Err("摄像头不支持变倍控制".into()); }
        if axis == "focus" && !config.onvif.focus { return Err("摄像头不支持焦点控制".into()); }
    } else if action != "stop" && !service.status.lock().unwrap_or_else(|p| p.into_inner()).registered {
        return Err("摄像机尚未注册".into());
    }
    let (response, result) = oneshot::channel();
    service.command.send(ControlRequest { axis: axis.into(), action: action.into(), speed, command, response }).await
        .map_err(|_| "相机控制通道已关闭".to_string())?;
    result.await.map_err(|_| "相机控制通道已关闭".to_string())?
}

pub async fn start(root: PathBuf) -> Result<Option<Arc<CameraService>>, String> {
    let mut config = CameraConfig::load(&root)?;
    let sip = Arc::new(UdpSocket::bind(&config.sip_bind).await.map_err(|error| format!("相机 SIP 监听失败 {}：{error}", config.sip_bind))?);
    config.sip_bind = sip.local_addr().map_err(|e| e.to_string())?.to_string();
    let rtp = Arc::new(UdpSocket::bind("0.0.0.0:0").await.map_err(|error| format!("相机 RTP 监听失败：{error}"))?);
    let settings = settings::Settings::new(config.revision)?;
    let (command, command_rx) = mpsc::channel(16);
    let (nals, _) = broadcast::channel(128);
    let service = Arc::new(CameraService {
        config: Arc::new(RwLock::new(config)), root, sip, settings, command, control_owners: tokio::sync::Mutex::new([None, None]),
        status: Arc::new(Mutex::new(CameraStatus::default())), latest: Arc::new(Mutex::new(None)),
    });
    let _ = SERVICE.set(service.clone());
    tokio::spawn(run_platform(service.clone(), rtp, nals.clone(), command_rx));
    tokio::spawn(run_decoder(service.clone(), nals));
    println!("[camera] GB28181 配置服务已启动；只有保存的摄像头才会进入播放");
    Ok(Some(service))
}

fn md5_hex(value: &str) -> String {
    let mut hasher = Md5::new();
    hasher.update(value.as_bytes());
    hex::encode(hasher.finalize())
}

fn sip_response(req: &SipMessage, code: u32, reason: &str, extra: &[(&str, &str)], body: &str) -> String {
    let mut text = format!(
        "SIP/2.0 {code} {reason}\r\nVia: {}\r\nFrom: {}\r\nTo: {}\r\nCall-ID: {}\r\nCSeq: {}\r\n",
        req.get_header("Via").unwrap_or_default(),
        req.get_header("From").unwrap_or_default(),
        req.get_header("To").unwrap_or_default(),
        req.get_header("Call-ID").unwrap_or("camera"),
        req.get_header("CSeq").unwrap_or("1 REGISTER"),
    );
    for (name, value) in extra { text.push_str(&format!("{name}: {value}\r\n")); }
    if body.is_empty() {
        text.push_str("Content-Length: 0\r\n\r\n");
    } else {
        text.push_str(&format!("Content-Type: Application/MANSCDP+xml\r\nContent-Length: {}\r\n\r\n{body}", body.len()));
    }
    text
}

fn sip_request(config: &CameraConfig, method: &str, target: &str, call_id: &str, cseq: &str, body: &str) -> String {
    let port = config.sip_bind.rsplit(':').next().unwrap_or("5060");
    let via = format!("SIP/2.0/UDP {}:{};branch=z9hG4bK{}{}", config.local_ip, port, method, call_id);
    let mut text = format!(
        "{method} sip:{target}@{} SIP/2.0\r\nVia: {via}\r\nFrom: <sip:{}@{}>;tag=exhibition\r\nTo: <sip:{target}@{}>\r\nCall-ID: {call_id}\r\nCSeq: {cseq}\r\nContact: <sip:{}@{}:{}>\r\nMax-Forwards: 70\r\n",
        config.platform_domain, config.platform_id, config.platform_domain, config.platform_domain,
        config.platform_id, config.local_ip, port
    );
    if body.is_empty() {
        text.push_str("Content-Length: 0\r\n\r\n");
    } else {
        let content_type = if method == "INVITE" { "application/sdp" } else { "Application/MANSCDP+xml" };
        text.push_str(&format!("Content-Type: {content_type}\r\nContent-Length: {}\r\n\r\n{body}", body.len()));
    }
    text
}

fn invite_sdp(config: &CameraConfig, rtp_port: u16) -> String {
    format!(
        "v=0\r\no={} 0 0 IN IP4 {}\r\ns=Play\r\nc=IN IP4 {}\r\nt=0 0\r\nm=video {rtp_port} RTP/AVP 96\r\na=recvonly\r\ny={SSRC:010}\r\n",
        config.platform_id, config.local_ip, config.local_ip
    )
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct CatalogXml {
    #[serde(rename = "CmdType")] cmd_type: String,
    #[serde(rename = "@CmdType")] attr_cmd_type: String,
    #[serde(rename = "SN")] sn: String,
    #[serde(rename = "@SN")] attr_sn: String,
    #[serde(rename = "DeviceID")] device_id: String,
    #[serde(rename = "@DeviceID")] attr_device_id: String,
    #[serde(rename = "DeviceList")] devices: CatalogDevices,
}
#[derive(Default, Deserialize)]
#[serde(default)]
struct CatalogDevices { #[serde(rename = "Item")] items: Vec<CatalogItem> }
#[derive(Default, Deserialize)]
#[serde(default)]
struct CatalogItem { #[serde(rename = "DeviceID")] id: String, #[serde(rename = "Status")] status: String }
struct Catalog { sn: String, device_id: String, channels: Vec<(String, String)> }
fn parse_catalog(body: &str) -> Option<Catalog> {
    let body = body.trim();
    // 上游与部分设备使用 GB2312 XML 声明；SIP 文本此时已解码，去掉声明再解析。
    let body = if body.starts_with("<?xml") { body.split_once("?>")?.1.trim() } else { body };
    if !body.starts_with("<Response") { return None; }
    let xml: CatalogXml = quick_xml::de::from_str(body).ok()?;
    if xml.cmd_type != "Catalog" && xml.attr_cmd_type != "Catalog" { return None; }
    Some(Catalog {
        sn: if xml.sn.is_empty() { xml.attr_sn } else { xml.sn },
        device_id: if xml.device_id.is_empty() { xml.attr_device_id } else { xml.device_id },
        channels: xml.devices.items.into_iter().map(|item| (item.id, item.status)).collect(),
    })
}
fn catalog_query(device_id: &str, sn: u64) -> String {
    format!("<Query><CmdType>Catalog</CmdType><SN>{sn}</SN><DeviceID>{device_id}</DeviceID></Query>")
}
async fn local_config(config: &CameraConfig, peer: SocketAddr) -> CameraConfig {
    let mut local = config.clone();
    if local.local_ip.is_empty() || (local.local_ip == "127.0.0.1" && !peer.ip().is_loopback()) {
        if let Ok(route) = UdpSocket::bind("0.0.0.0:0").await {
            if route.connect(peer).await.is_ok() {
                if let Ok(address) = route.local_addr() { local.local_ip = address.ip().to_string(); }
            }
        }
    }
    local
}

fn ptz_hex(code: u8, pan: u8, tilt: u8, zoom: u8) -> String {
    let mut bytes = [0xA5, 0x0F, 0x01, code, pan, tilt, zoom, 0];
    bytes[7] = bytes[..7].iter().fold(0u8, |sum, byte| sum.wrapping_add(*byte));
    hex::encode(bytes)
}

fn ptz_command(command: Command) -> String {
    match command {
        Command::Focus { near: true, speed } => ptz_hex(0x40 | 0x02, speed, 0, 0),
        Command::Focus { near: false, speed } => ptz_hex(0x40 | 0x01, speed, 0, 0),
        Command::Zoom { inside: true, speed } => ptz_hex(0x10, 0, 0, speed),
        Command::Zoom { inside: false, speed } => ptz_hex(0x20, 0, 0, speed),
        Command::StopFocus => ptz_hex(0x40, 0, 0, 0),
        Command::StopZoom => ptz_hex(0, 0, 0, 0),
    }
}

fn control_xml(channel: &str, sn: u64, ptz: &str) -> String {
    format!("<?xml version=\"1.0\" encoding=\"GB2312\"?>\r\n<Control><CmdType>DeviceControl</CmdType><SN>{sn}</SN><DeviceID>{channel}</DeviceID><PTZCmd>{ptz}</PTZCmd></Control>")
}

async fn send_ptz(config: &CameraConfig, sip: &UdpSocket, device: SocketAddr, channel: &str, command: Command, sn: u64) -> Result<(), String> {
    let call_id = format!("ptz{sn:08}");
    let body = control_xml(channel, sn, &ptz_command(command));
    let request = sip_request(config, "MESSAGE", channel, &call_id, "1 MESSAGE", &body);
    sip.send_to(request.as_bytes(), device).await.map(|_| ()).map_err(|error| format!("相机控制消息发送失败：{error}"))
}

async fn run_platform(service: Arc<CameraService>, rtp: Arc<UdpSocket>, nals: broadcast::Sender<Vec<u8>>, mut commands: mpsc::Receiver<ControlRequest>) {
    let sip = &service.sip;
    let mut revision = service.settings.revision.subscribe();
    let mut config = service.config_snapshot();
    let mut sip_buf = vec![0u8; 65535];
    let mut rtp_buf = vec![0u8; 65535];
    let mut ps_reassembly = Vec::new();
    let mut device: Option<SocketAddr> = None;
    let mut invite_sent = false;
    let mut streaming = false;
    let mut invite_call = String::new();
    let mut saved_session = false;
    let mut catalog_sn = 1u64;
    let mut sn = 10u64;

    loop {
        tokio::select! {
            changed = revision.changed() => {
                if changed.is_err() { break; }
                if let Some(peer) = device {
                    if streaming {
                        let bye = sip_request(&config, "BYE", &config.channel_id, &invite_call, "2 BYE", "");
                        let _ = sip.send_to(bye.as_bytes(), peer).await;
                    }
                }
                config = service.config_snapshot();
                device = service.settings.active_peer(&config);
                saved_session = device.is_some();
                streaming = false; invite_sent = false; ps_reassembly.clear();
                *service.status.lock().unwrap_or_else(|p| p.into_inner()) = CameraStatus::default();
                *service.latest.lock().unwrap_or_else(|p| p.into_inner()) = None;
                if let Some(peer) = device {
                    config = local_config(&config, peer).await;
                    service.status.lock().unwrap_or_else(|p| p.into_inner()).registered = true;
                    catalog_sn += 1;
                    let request = sip_request(&config, "MESSAGE", &config.device_id, &format!("catalog-{catalog_sn}"), "1 MESSAGE", &catalog_query(&config.device_id, catalog_sn));
                    let _ = sip.send_to(request.as_bytes(), peer).await;
                }
            }
            received = sip.recv_from(&mut sip_buf) => {
                let Ok((length, peer)) = received else { continue; };
                let Ok(text) = std::str::from_utf8(&sip_buf[..length]) else { continue; };
                let Ok(message) = SipMessage::parse(text) else { continue; };
                if message.method == Some(SipMethod::Register) {
                    let stored = service.config_snapshot();
                    let authorized = service.settings.observe_registration(peer, &message, &stored);
                    if message.get_header("Authorization").is_none() {
                        let challenge = format!("Digest realm=\"{}\", nonce=\"{}\", algorithm=MD5", stored.platform_domain, service.settings.nonce);
                        let response = sip_response(&message, 401, "Unauthorized", &[("WWW-Authenticate", &challenge)], "");
                        let _ = sip.send_to(response.as_bytes(), peer).await;
                    } else {
                        // 未保存的注册只用于发现和校验，不切换播放，不改变有效配置。
                        let response = if authorized { sip_response(&message, 200, "OK", &[], "") }
                            else { sip_response(&message, 403, "Forbidden", &[], "") };
                        let _ = sip.send_to(response.as_bytes(), peer).await;
                        if authorized {
                            let candidate = service.settings.pending(peer, &stored).unwrap_or_else(|| settings::ConnectionInput {
                                protocol: "gb28181".into(), onvif_port:80, onvif_tls:false, service_path:"/onvif/device_service".into(), username:String::new(), profile_token:String::new(),
                                address: peer.ip().to_string(), sip_port: peer.port(), device_id: stored.device_id.clone(),
                                channel_id: stored.channel_id.clone(), password: stored.password.clone(),
                            });
                            saved_session = stored.protocol == "gb28181" && stored.enabled && candidate.device_id == stored.device_id
                                && candidate.channel_id == stored.channel_id && settings::selected_address(&stored, peer);
                            config = stored.clone();
                            config.enabled = true;
                            config.camera_address = candidate.address;
                            config.camera_port = candidate.sip_port;
                            config.device_id = candidate.device_id;
                            config.channel_id = candidate.channel_id;
                            config.password = candidate.password;
                            config = local_config(&config, peer).await;
                            device = Some(peer);
                            if saved_session {
                                service.status.lock().unwrap_or_else(|p| p.into_inner()).registered = true;
                            }
                            if !invite_sent {
                                catalog_sn = catalog_sn.wrapping_add(1);
                                let request = sip_request(&config, "MESSAGE", &config.device_id, &format!("catalog-{catalog_sn}"), "1 MESSAGE", &catalog_query(&config.device_id, catalog_sn));
                                let _ = sip.send_to(request.as_bytes(), peer).await;
                            }
                        }
                    }
                } else if message.method == Some(SipMethod::Message) {
                    let response = sip_response(&message, 200, "OK", &[], "");
                    let _ = sip.send_to(response.as_bytes(), peer).await;
                    if let Some(catalog) = parse_catalog(&message.body) {
                        service.settings.update_channels(peer, catalog.channels.clone());
                        // 测试请求使用独立 SN，绝不能因为测试的 Catalog 而发起播放。
                        if saved_session && config.enabled && device == Some(peer) && catalog.sn == catalog_sn.to_string()
                            && catalog.device_id == config.device_id
                            && catalog.channels.iter().any(|(id, state)| id == &config.channel_id && state.eq_ignore_ascii_case("ON"))
                            && !invite_sent {
                            invite_sent = true;
                            invite_call = format!("camera-{}-{}", std::process::id(), config.revision);
                            let sdp = invite_sdp(&config, rtp.local_addr().map(|addr| addr.port()).unwrap_or(0));
                            let request = sip_request(&config, "INVITE", &config.channel_id, &invite_call, "1 INVITE", &sdp);
                            let _ = sip.send_to(request.as_bytes(), peer).await;
                        }
                    }
                } else if message.method.is_none() && device == Some(peer)
                    && message.get_header("Call-ID") == Some(invite_call.as_str()) {
                    let cseq = message.get_header("CSeq").unwrap_or_default();
                    if cseq.contains("INVITE") && message.status_code == Some(SipStatusCode::Ok) && invite_sent {
                        streaming = true;
                        service.status.lock().unwrap_or_else(|p| p.into_inner()).streaming = true;
                        let ack = sip_request(&config, "ACK", &config.channel_id, &invite_call, "1 ACK", "");
                        let _ = sip.send_to(ack.as_bytes(), peer).await;
                    }
                } else if message.method == Some(SipMethod::Bye) && device == Some(peer)
                    && message.get_header("Call-ID") == Some(invite_call.as_str()) {
                    let response = sip_response(&message, 200, "OK", &[], "");
                    let _ = sip.send_to(response.as_bytes(), peer).await;
                    streaming = false; invite_sent = false;
                    service.status.lock().unwrap_or_else(|p| p.into_inner()).streaming = false;
                }
                let _ = service.settings.events.send((peer, message));
            }
            received = rtp.recv_from(&mut rtp_buf), if streaming => {
                let Ok((length, peer)) = received else { continue; };
                if device.is_none_or(|selected| selected.ip() != peer.ip()) { continue; }
                let packet = &rtp_buf[..length];
                if packet.len() < 12 || packet[0] >> 6 != 2 || packet[1] & 0x7F != 96 { continue; }
                let ssrc = u32::from_be_bytes([packet[8], packet[9], packet[10], packet[11]]);
                if ssrc != SSRC { continue; }
                let mut offset = 12 + (packet[0] as usize & 15) * 4;
                if offset > length { continue; }
                if packet[0] & 0x10 != 0 {
                    if offset + 4 > length { continue; }
                    offset += 4 + u16::from_be_bytes([packet[offset + 2], packet[offset + 3]]) as usize * 4;
                }
                let padding = if packet[0] & 0x20 != 0 { packet[length - 1] as usize } else { 0 };
                if offset + padding > length { continue; }
                if ps_reassembly.len() + length > 8 * 1024 * 1024 { ps_reassembly.clear(); }
                ps_reassembly.extend_from_slice(&packet[offset..length - padding]);
                if packet[1] & 0x80 != 0 {
                    if let Ok(nalus) = ps::parse_ps_to_nal_units(&ps_reassembly) {
                        for nalu in nalus { let _ = nals.send(nalu); }
                        let mut status = service.status.lock().unwrap_or_else(|p| p.into_inner());
                        status.frames = status.frames.saturating_add(1);
                    }
                    ps_reassembly.clear();
                }
            }
            command = commands.recv() => {
                let Some(request) = command else { break; };
                let result = if config.protocol == "onvif" {
                    onvif::control(&config, &request.axis, &request.action, request.speed).await
                } else if let Some(peer) = device {
                    sn = sn.wrapping_add(1);
                    send_ptz(&config, sip, peer, &config.channel_id, request.command, sn).await
                } else {
                    Err("摄像机尚未注册".into())
                };
                let _ = request.response.send(result);
            }
        }
    }
}

// Windows 相机平台仅截取真实视频帧并返回 JPEG；图片库、云 API 和编辑合成不在此执行。
async fn capture_jpeg(service: &CameraService) -> Result<Vec<u8>, String> {
    static CAPTURES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let _permit = CAPTURES.try_acquire().map_err(|_| "正在拍照，请稍后".to_string())?;
    let config = service.config_snapshot();
    let active = service.status();
    if active["registered"] != true || active["streaming"] != true {
        return Err("摄像头未连接".into());
    }
    let source = {
        let latest = service.latest.lock().unwrap_or_else(|error| error.into_inner());
        latest.as_ref().filter(|frame| frame.revision == config.revision && frame.decoded_at.elapsed() < Duration::from_secs(2))
            .map(|frame| (frame.bytes.clone(), frame.width, frame.height))
    };
    let Some((bytes, width, height)) = source else { return Err("没有可拍摄的实时画面".into()); };
    let result = tokio::time::timeout(Duration::from_secs(8), async {
        let mut child = config.ffmpeg_command()?
            .args(["-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pixel_format", "yuv420p", "-video_size", &format!("{width}x{height}"), "-i", "pipe:0", "-vf", "scale=in_color_matrix=bt709:out_color_matrix=bt601:in_range=tv:out_range=pc", "-frames:v", "1", "-pix_fmt", "yuvj420p", "-q:v", "2", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"])
            .kill_on_drop(true).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn()?;
        if let Some(mut input) = child.stdin.take() { input.write_all(&bytes).await?; }
        child.wait_with_output().await
    }).await;
    match result {
        Ok(Ok(output)) if output.status.success() && output.stdout.len() <= 16 * 1024 * 1024 && output.stdout.starts_with(&[0xff,0xd8]) && output.stdout.ends_with(&[0xff,0xd9]) => Ok(output.stdout),
        _ => Err("相机照片生成失败，请重新拍照".into()),
    }
}

fn rtsp_command(config: &CameraConfig) -> Result<ProcessCommand, String> {
    let url = onvif::stream_url(config)?;
    let mut command = config.ffmpeg_command().map_err(|_| "找不到摄像头视频组件")?;
    command.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-rtsp_transport", "tcp", "-timeout", "5000000", "-i", &url, "-an"]);
    // 不将 FFmpeg stderr 转给客户或日志，避免其 URL 中含设备密码。
    command.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
    Ok(command)
}

async fn verify_stream(config: &CameraConfig) -> Result<(), String> {
    let mut command = rtsp_command(config)?;
    command.args(["-vf", "scale=16:16", "-frames:v", "1", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"]);
    let output = tokio::time::timeout(Duration::from_secs(8), command.output()).await;
    match output {
        Ok(Ok(output)) if output.status.success() && output.stdout.len() == 384 => Ok(()),
        _ => Err("摄像头视频连接失败，请检查账号、通道和取流权限".into()),
    }
}

async fn run_onvif_decoder(service: &Arc<CameraService>, current: &CameraConfig, revision: &mut tokio::sync::watch::Receiver<u64>) {
    let result = async {
        let mut command = rtsp_command(current)?;
        command.args(["-vf", &format!("scale={}:{}", current.width, current.height), "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"]);
        let mut child = command.spawn().map_err(|_| "摄像头视频组件启动失败".to_owned())?;
        let mut output = child.stdout.take().ok_or("摄像头视频输出不可用")?;
        let mut frame = vec![0u8; current.width as usize * current.height as usize * 3 / 2];
        loop {
            tokio::select! {
                changed = revision.changed() => { let _ = changed; let _ = child.kill().await; return Ok(()); },
                received = tokio::time::timeout(Duration::from_secs(8), output.read_exact(&mut frame)) => {
                    match received {
                        Ok(Ok(_)) => {
                            *service.latest.lock().unwrap_or_else(|p| p.into_inner()) = Some(CameraFrame { bytes:frame.clone(), width:current.width, height:current.height, revision:current.revision, decoded_at:std::time::Instant::now() });
                            let mut status = service.status.lock().unwrap_or_else(|p| p.into_inner());
                            status.registered = true; status.streaming = true; status.decoded += 1; status.frames += 1; status.error.clear();
                        },
                        _ => { let _ = child.kill().await; return Err("摄像头视频连接中断".to_owned()); },
                    }
                }
            }
        }
    };
    if let Err(error) = result.await {
        if service.config_snapshot().revision == current.revision {
            let mut status = service.status.lock().unwrap_or_else(|p| p.into_inner());
            status.registered = false; status.streaming = false; status.error = error;
        }
    }
    *service.latest.lock().unwrap_or_else(|p| p.into_inner()) = None;
    tokio::select! { _ = tokio::time::sleep(Duration::from_secs(1)) => {}, _ = revision.changed() => {} }
}

async fn run_decoder(service: Arc<CameraService>, nals: broadcast::Sender<Vec<u8>>) {
    let mut revision = service.settings.revision.subscribe();
    loop {
        let current = service.config_snapshot();
        if !current.enabled {
            tokio::time::sleep(Duration::from_millis(250)).await;
            continue;
        }
        if current.protocol == "onvif" {
            run_onvif_decoder(&service, &current, &mut revision).await;
            continue;
        }
        let frame_len = (current.width * current.height * 3 / 2) as usize;
        let mut child = match current.ffmpeg_command().and_then(|mut command| command
            .args(["-hide_banner", "-loglevel", "error", "-f", "h264", "-i", "pipe:0", "-vf", &format!("scale={}:{}", current.width, current.height), "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"])
            .kill_on_drop(true)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn())
        {
            Ok(child) => child,
            Err(error) => {
                eprintln!("[camera] 无法启动 FFmpeg 解码：{error}");
                tokio::time::sleep(Duration::from_secs(3)).await;
                continue;
            }
        };
        let mut stdin = child.stdin.take();
        let mut stdout = child.stdout.take();
        let mut reader = nals.subscribe();
        let writer = tokio::spawn(async move {
            loop {
                match reader.recv().await {
                    Ok(nalu) => {
                        if let Some(input) = stdin.as_mut() {
                            if input.write_all(&[0, 0, 0, 1]).await.is_err() || input.write_all(&nalu).await.is_err() { break; }
                            let _ = input.flush().await;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                }
            }
        });
        let frame_sink = service.latest.clone();
        let frame_status = service.status.clone();
        let decoded_dimensions = (current.width, current.height);
        let decoded_revision = current.revision;
        let reading = tokio::spawn(async move {
            if let Some(output) = stdout.as_mut() {
                let mut frame = vec![0u8; frame_len];
                loop {
                    if output.read_exact(&mut frame).await.is_err() { break; }
                    if let Ok(mut slot) = frame_sink.lock() { *slot = Some(CameraFrame { bytes: frame.clone(), width: decoded_dimensions.0, height: decoded_dimensions.1, revision: decoded_revision, decoded_at: std::time::Instant::now() }); }
                    if let Ok(mut current) = frame_status.lock() { current.decoded = current.decoded.saturating_add(1); }
                }
            }
        });
        tokio::select! {
            _ = child.wait() => {},
            _ = revision.changed() => { let _ = child.kill().await; },
        }
        writer.abort();
        reading.abort();
        let _ = writer.await;
        let _ = reading.await;
        *service.latest.lock().unwrap_or_else(|p| p.into_inner()) = None;
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[cfg(test)]
mod ptz_tests {
    use super::{ptz_command, Command};
    use gb28181_rs::manscdp::{parse_ptz_command, PtzCommand};

    #[test]
    fn directional_ptz_speed_and_release_stop_commands_are_encoded() {
        assert_eq!(
            parse_ptz_command(&ptz_command(Command::Focus { near: true, speed: 200 })),
            PtzCommand::Lens { bits: 2, focus_speed: 200, iris_speed: 0 },
        );
        assert_eq!(
            parse_ptz_command(&ptz_command(Command::Zoom { inside: true, speed: 180 })),
            PtzCommand::Move { bits: 0x10, pan_speed: 0, tilt_speed: 0, zoom_speed: 180 },
        );
        assert_eq!(
            parse_ptz_command(&ptz_command(Command::StopZoom)),
            PtzCommand::Move { bits: 0, pan_speed: 0, tilt_speed: 0, zoom_speed: 0 },
        );
        assert_eq!(
            parse_ptz_command(&ptz_command(Command::StopFocus)),
            PtzCommand::Lens { bits: 0, focus_speed: 0, iris_speed: 0 },
        );
    }
}
