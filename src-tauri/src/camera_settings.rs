//! 相机配置事务：主动发现与 GB 注册目录合并；凭短期测试令牌显式保存。
use super::*;
use std::collections::HashMap;
use std::time::Instant;
use gb28181_rs::sip::DigestAuthParams;

const TEST_TTL: Duration = Duration::from_secs(120);
const DEVICE_TTL: Duration = Duration::from_secs(3600);

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ConnectionInput {
    #[serde(default = "default_protocol")]
    pub protocol: String,
    pub address: String,
    pub sip_port: u16,
    pub device_id: String,
    pub channel_id: String,
    pub password: String,
    #[serde(default = "default_onvif_port")]
    pub onvif_port: u16,
    #[serde(default)]
    pub onvif_tls: bool,
    #[serde(default = "default_service_path")]
    pub service_path: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub profile_token: String,
}
pub(super) fn default_protocol() -> String { "gb28181".into() }
pub(super) fn default_onvif_port() -> u16 { 80 }
pub(super) fn default_service_path() -> String { "/onvif/device_service".into() }

impl ConnectionInput {
    pub fn validate(&self) -> Result<(), String> {
        let ip = self.address.parse::<std::net::Ipv4Addr>().map_err(|_| "请输入摄像头 IPv4 地址，不要包含协议或端口")?;
        if ip.is_unspecified() || ip.is_multicast() || ip.is_broadcast() {
            return Err("摄像头地址不能是未指定地址、组播地址或广播地址".into());
        }
        if self.protocol == "onvif" {
            if self.onvif_port == 0 { return Err("摄像头服务端口必须在 1 到 65535 之间".into()); }
            if !self.service_path.starts_with('/') || self.service_path.len() > 1024 || self.service_path.chars().any(char::is_control) { return Err("摄像头服务路径无效".into()); }
            if self.username.len() > 128 || self.username.chars().any(char::is_control) || self.password.len() > 128 || self.password.chars().any(char::is_control) || self.profile_token.len() > 1024 { return Err("摄像头账号或通道无效".into()); }
            return Ok(());
        }
        if self.protocol != "gb28181" { return Err("未知的摄像头接入方式".into()); }
        if self.sip_port == 0 { return Err("SIP 端口必须在 1 到 65535 之间".into()); }
        for (label, value) in [("设备 ID", &self.device_id), ("通道 ID", &self.channel_id)] {
            if value.len() != 20 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
                return Err(format!("{label}必须是 20 位数字"));
            }
        }
        if self.password.is_empty() || self.password.len() > 128 || self.password.chars().any(char::is_control) {
            return Err("请输入 GB28181 密码（1 至 128 字节，不能包含控制字符）".into());
        }
        Ok(())
    }
    pub fn peer(&self) -> SocketAddr { SocketAddr::new(self.address.parse().expect("已校验地址"), self.sip_port) }
    fn matches_config(&self, config: &CameraConfig) -> bool {
        self.protocol == config.protocol && self.address == config.camera_address
            && (if self.protocol == "onvif" { self.onvif_port == config.onvif_port && self.onvif_tls == config.onvif_tls && self.service_path == config.service_path && self.username == config.username } else { self.sip_port == config.camera_port
            && self.device_id == config.device_id && self.channel_id == config.channel_id
            })
    }
    fn resolve(mut self, config: &CameraConfig) -> Self {
        self.address = self.address.trim().to_string();
        self.device_id = self.device_id.trim().to_string();
        self.channel_id = self.channel_id.trim().to_string();
        if self.password.is_empty() && config.enabled && self.matches_config(config) {
            self.password = config.password.clone();
        }
        self
    }
}

struct Observation {
    peer: SocketAddr,
    device_id: String,
    auth: Option<DigestAuthParams>,
    seen: Instant,
    channels: Vec<(String, String)>,
}
struct Grant {
    input: ConnectionInput,
    revision: u64,
    issued: Instant,
    session: Option<onvif::Session>,
}
pub(super) struct Settings {
    pub nonce: String,
    observations: Mutex<Vec<Observation>>,
    grants: Mutex<HashMap<String, Grant>>,
    pending: Mutex<Vec<(ConnectionInput, Instant)>>,
    pub events: broadcast::Sender<(SocketAddr, SipMessage)>,
    pub revision: tokio::sync::watch::Sender<u64>,
}
fn random_id() -> Result<String, String> {
    let mut bytes = [0; 24];
    getrandom::fill(&mut bytes).map_err(|e| format!("无法生成相机测试凭据：{e}"))?;
    Ok(hex::encode(bytes))
}
fn sip_user(value: &str) -> Option<&str> { value.split("sip:").nth(1)?.split('@').next() }

pub(super) fn digest_matches(auth: &DigestAuthParams, device: &str, password: &str, realm: &str, nonce: &str) -> bool {
    if auth.username != device || auth.realm != realm || auth.nonce != nonce || auth.response.is_empty() { return false; }
    if auth.algorithm.as_deref().is_some_and(|value| !value.eq_ignore_ascii_case("MD5")) { return false; }
    let ha1 = md5_hex(&format!("{device}:{realm}:{password}"));
    let ha2 = md5_hex(&format!("REGISTER:{}", auth.uri));
    let expected = match auth.qop.as_deref() {
        None => md5_hex(&format!("{ha1}:{nonce}:{ha2}")),
        Some("auth") => {
            let (Some(nc), Some(cnonce)) = (&auth.nc, &auth.cnonce) else { return false; };
            md5_hex(&format!("{ha1}:{nonce}:{nc}:{cnonce}:auth:{ha2}"))
        }
        _ => return false,
    };
    expected.eq_ignore_ascii_case(&auth.response)
}

impl Settings {
    pub fn new(revision: u64) -> Result<Self, String> {
        Ok(Self {
            nonce: random_id()?, observations: Mutex::new(Vec::new()), grants: Mutex::new(HashMap::new()), pending: Mutex::new(Vec::new()),
            events: broadcast::channel(128).0, revision: tokio::sync::watch::channel(revision).0,
        })
    }
    pub fn observe_registration(&self, peer: SocketAddr, message: &SipMessage, config: &CameraConfig) -> bool {
        let auth = message.get_header("Authorization").and_then(|header| parse_digest_auth(header).ok());
        let id = message.get_header("From").and_then(sip_user).unwrap_or("");
        if id.len() != 20 || !id.bytes().all(|b| b.is_ascii_digit()) { return false; }
        let mut observations = self.observations.lock().unwrap_or_else(|p| p.into_inner());
        observations.retain(|item| item.seen.elapsed() < DEVICE_TTL);
        let existing = observations.iter().position(|item| item.peer == peer && item.device_id == id);
        let index = match existing {
            Some(index) => index,
            None if observations.len() < 64 => {
                observations.push(Observation { peer, device_id: id.into(), auth: None, seen: Instant::now(), channels: Vec::new() });
                observations.len() - 1
            }
            None => return false,
        };
        let observation = &mut observations[index];
        observation.seen = Instant::now();
        if auth.is_some() { observation.auth = auth; }
        let accepted_saved = config.protocol == "gb28181" && config.enabled && id == config.device_id && selected_address(config, peer)
            && observation.auth.as_ref().is_some_and(|auth| digest_matches(auth, id, &config.password, &config.platform_domain, &self.nonce));
        let accepted_pending = self.pending.lock().unwrap_or_else(|p| p.into_inner()).iter()
            .filter(|(input, issued)| issued.elapsed() < TEST_TTL && input.peer() == peer && input.device_id == id)
            .any(|(input, _)| observation.auth.as_ref().is_some_and(|auth| digest_matches(auth, id, &input.password, &config.platform_domain, &self.nonce)));
        accepted_saved || accepted_pending
    }
    pub fn update_channels(&self, peer: SocketAddr, channels: Vec<(String, String)>) {
        if let Some(item) = self.observations.lock().unwrap_or_else(|p| p.into_inner()).iter_mut().find(|item| item.peer == peer) {
            item.channels = channels;
        }
    }
    pub fn pending(&self, peer: SocketAddr, config: &CameraConfig) -> Option<ConnectionInput> {
        let pending = self.pending.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let observations = self.observations.lock().unwrap_or_else(|p| p.into_inner());
        pending.iter()
            .filter(|(input, issued)| issued.elapsed() < TEST_TTL && input.peer() == peer)
            .find(|(input, _)| observations.iter().any(|item|
                item.peer == peer && item.device_id == input.device_id && item.auth.as_ref().is_some_and(|auth| digest_matches(auth, &input.device_id, &input.password, &config.platform_domain, &self.nonce))))
            .map(|(input, _)| input.clone())
    }
    pub fn add_pending(&self, input: ConnectionInput) {
        let mut pending = self.pending.lock().unwrap_or_else(|p| p.into_inner());
        pending.retain(|(_, issued)| issued.elapsed() < TEST_TTL);
        pending.retain(|(current, _)| current != &input);
        if pending.len() < 64 { pending.push((input, Instant::now())); }
    }

    pub fn verified_peer(&self, input: &ConnectionInput, config: &CameraConfig) -> bool {
        self.observations.lock().unwrap_or_else(|p| p.into_inner()).iter().any(|item| {
            item.peer == input.peer() && item.device_id == input.device_id && item.seen.elapsed() < DEVICE_TTL
                && item.auth.as_ref().is_some_and(|auth| digest_matches(auth, &input.device_id, &input.password, &config.platform_domain, &self.nonce))
        })
    }
    pub fn active_peer(&self, config: &CameraConfig) -> Option<SocketAddr> {
        self.observations.lock().unwrap_or_else(|p| p.into_inner()).iter().find(|item| {
            config.protocol == "gb28181" && config.enabled && item.device_id == config.device_id && selected_address(config, item.peer) && item.seen.elapsed() < DEVICE_TTL
                && item.auth.as_ref().is_some_and(|auth| digest_matches(auth, &config.device_id, &config.password, &config.platform_domain, &self.nonce))
        }).map(|item| item.peer)
    }
    pub fn devices(&self, config: &CameraConfig) -> Value {
        let observations = self.observations.lock().unwrap_or_else(|p| p.into_inner());
        let devices: Vec<Value> = observations.iter().filter(|item| item.seen.elapsed() < DEVICE_TTL).flat_map(|item| {
            let channels = if item.channels.is_empty() { vec![(item.device_id.clone(), "UNKNOWN".into())] } else { item.channels.clone() };
            channels.into_iter().map(|(channel, state)| json!({
                "protocol": "gb28181", "name": item.device_id, "address": item.peer.ip().to_string(), "sipPort": item.peer.port(), "deviceId": item.device_id,
                "channelId": channel, "online": state == "ON", "registered": item.auth.is_some(),
                "selected": config.enabled && config.device_id == item.device_id && selected_address(config, item.peer),
            })).collect::<Vec<_>>()
        }).collect();
        json!({"devices": devices})
    }
    fn issue(&self, input: ConnectionInput, revision: u64, session: Option<onvif::Session>) -> Result<String, String> {
        let mut grants = self.grants.lock().unwrap_or_else(|p| p.into_inner());
        grants.retain(|_, grant| grant.issued.elapsed() < TEST_TTL);
        if grants.len() >= 64 { return Err("相机测试过于频繁，请稍后重试".into()); }
        let token = random_id()?;
        grants.insert(token.clone(), Grant { input, revision, issued: Instant::now(), session });
        Ok(token)
    }
}

pub(super) fn selected_address(config: &CameraConfig, peer: SocketAddr) -> bool {
    config.camera_address.is_empty() || (config.camera_address == peer.ip().to_string() && config.camera_port == peer.port())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct TestRequest { config: ConnectionInput, revision: u64 }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SaveRequest { config: ConnectionInput, test_token: String }

pub(super) async fn read_config(State(service): State<Arc<CameraService>>) -> impl IntoResponse {
    let config = service.config_snapshot();
    Json(json!({
        "enabled": config.enabled, "revision": config.revision,
        "config": {"protocol":config.protocol,"address": config.camera_address, "sipPort": config.camera_port, "deviceId": config.device_id, "channelId": config.channel_id, "password": "", "onvifPort":config.onvif_port, "onvifTls":config.onvif_tls, "servicePath":config.service_path, "username":config.username, "profileToken":config.onvif.profile},
        "hasPassword": config.enabled && !config.password.is_empty(),
        "platform": {"id": config.platform_id, "domain": config.platform_domain, "sipPort": service.sip.local_addr().map(|a| a.port()).unwrap_or(5060)},
    }))
}
pub(super) async fn discover(State(service): State<Arc<CameraService>>) -> impl IntoResponse {
    static SEARCH: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let Ok(_permit) = SEARCH.try_acquire() else { return failure(StatusCode::TOO_MANY_REQUESTS, "正在搜索摄像头"); };
    let mut result = service.settings.devices(&service.config_snapshot());
    match onvif::discover().await {
        Ok(devices) => { result["devices"].as_array_mut().unwrap().extend(devices); result["message"] = json!(""); result["discovery"] = json!("onvif-ws-discovery+gb28181"); (StatusCode::OK, Json(result)) },
        Err(error) => failure(StatusCode::SERVICE_UNAVAILABLE, &error),
    }
}

async fn probe(service: &CameraService, input: &ConnectionInput) -> Result<(), String> {
    let config = service.config_snapshot();
    // 用平台收到的 REGISTER Digest 校验输入密码；不能将任意 SIP 200 当作认证成功。
    let mut events = service.settings.events.subscribe();
    if !service.settings.verified_peer(input, &config) {
        // 初次注册/认证可能恰好在测试期间到达，不修改当前配置，也不提前 INVITE。
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        while !service.settings.verified_peer(input, &config) {
            if tokio::time::timeout_at(deadline, events.recv()).await.is_err() {
                return Err("未验证摄像头注册或密码不匹配。请在摄像头端启用 GB28181，并配置本 Windows 地址、平台 ID、域和密码后重试。".into());
            }
        }
    }
    let sn = u64::from_le_bytes({ let mut bytes = [0; 8]; getrandom::fill(&mut bytes).map_err(|e| e.to_string())?; bytes }) % 1_000_000_000 + 1_000_000_000;
    let call = format!("test-{}", random_id()?);
    let local = local_config(&config, input.peer()).await;
    let query = catalog_query(&input.device_id, sn);
    let request = sip_request(&local, "MESSAGE", &input.device_id, &call, "1 MESSAGE", &query);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    for _ in 0..3 {
        service.sip.send_to(request.as_bytes(), input.peer()).await.map_err(|e| format!("Catalog 发送失败：{e}"))?;
        let next_retry = (tokio::time::Instant::now() + Duration::from_millis(1000)).min(deadline);
        loop {
            match tokio::time::timeout_at(next_retry, events.recv()).await {
                Ok(Ok((peer, message))) if peer == input.peer() => {
                    if let Some(catalog) = parse_catalog(&message.body) {
                        if catalog.sn != sn.to_string() || catalog.device_id != input.device_id { continue; }
                        if catalog.channels.iter().any(|(id, state)| id == &input.channel_id && state.eq_ignore_ascii_case("ON")) { return Ok(()); }
                        // 支持同 SN 的分包目录；找不到指定在线通道时继续等后续页。
                    } else if message.get_header("Call-ID") == Some(call.as_str()) && message.status_code.is_some_and(|code| code.code() >= 400) {
                        return Err("摄像头拒绝 Catalog 请求，请检查平台配置和权限".into());
                    }
                }
                Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
                _ => break,
            }
        }
    }
    Err("未收到匹配设备 ID、通道 ID 的在线 Catalog 目录；摄像头可能离线、通道填写错误或不允许本平台查询".into())
}

pub(super) async fn test_connection(State(service): State<Arc<CameraService>>, Json(request): Json<TestRequest>) -> impl IntoResponse {
    let base = service.config_snapshot();
    if base.revision != request.revision { return failure(StatusCode::CONFLICT, "其他平板已修改配置，请重新加载并测试"); }
    let input = request.config.resolve(&base);
    if let Err(error) = input.validate() { return failure(StatusCode::BAD_REQUEST, &error); }
    let (session, profiles) = if input.protocol == "onvif" {
        let connection = tokio::time::timeout(Duration::from_secs(25), onvif::connect(&input)).await;
        match connection {
            Ok(Ok((session, profiles))) => {
                let mut candidate = base.clone(); candidate.username = input.username.clone(); candidate.password = input.password.clone(); candidate.onvif = session.clone();
                if let Err(error) = verify_stream(&candidate).await { return failure(StatusCode::BAD_GATEWAY, &error); }
                (Some(session), profiles)
            },
            Ok(Err(error)) => return failure(StatusCode::BAD_GATEWAY, &error),
            Err(_) => return failure(StatusCode::GATEWAY_TIMEOUT, "摄像头连接超时"),
        }
    } else {
        service.settings.add_pending(input.clone());
        if let Err(error) = probe(&service, &input).await { return failure(StatusCode::BAD_GATEWAY, &error); }
        (None, Vec::new())
    };
    if service.config_snapshot().revision != base.revision { return failure(StatusCode::CONFLICT, "测试期间配置已改变，请重新测试"); }
    match service.settings.issue(input, base.revision, session) {
        Ok(token) => (StatusCode::OK, Json(json!({"ok": true, "testToken": token, "expiresInMs": TEST_TTL.as_millis(), "message": "连接成功", "profiles": profiles}))),
        Err(error) => failure(StatusCode::TOO_MANY_REQUESTS, &error),
    }
}
fn failure(code: StatusCode, message: &str) -> (StatusCode, Json<Value>) { (code, Json(json!({"ok": false, "message": message}))) }

impl CameraService {
    fn commit_connection(&self, request: SaveRequest) -> Result<(), (StatusCode, String)> {
        let mut current = self.config.write().unwrap_or_else(|p| p.into_inner());
        let input = request.config.resolve(&current);
        input.validate().map_err(|error| (StatusCode::BAD_REQUEST, error))?;
        let mut grants = self.settings.grants.lock().unwrap_or_else(|p| p.into_inner());
        let grant = grants.get(&request.test_token).ok_or((StatusCode::PRECONDITION_FAILED, "必须先测试连接成功，再点击保存".into()))?;
        if grant.issued.elapsed() >= TEST_TTL || grant.input != input || grant.revision != current.revision {
            return Err((StatusCode::PRECONDITION_FAILED, "测试已过期、填写内容或服务器配置已改变，请重新测试连接".into()));
        }
        let mut next = current.clone();
        next.enabled = true;
        next.protocol = input.protocol;
        next.onvif_port = input.onvif_port;
        next.onvif_tls = input.onvif_tls;
        next.service_path = input.service_path;
        next.username = input.username;
        next.onvif = grant.session.clone().unwrap_or_default();
        if next.protocol == "onvif" { next.width = next.onvif.width; next.height = next.onvif.height; }
        next.camera_address = input.address;
        next.camera_port = input.sip_port;
        next.device_id = input.device_id;
        next.channel_id = input.channel_id;
        next.password = input.password;
        next.revision = current.revision + 1;
        std::fs::create_dir_all(&self.root).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("无法创建相机配置目录：{e}")))?;
        let path = self.root.join("camera.json");
        let temporary = self.root.join("camera.json.tmp");
        let text = serde_json::to_vec_pretty(&next).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let write_result = (|| -> std::io::Result<()> {
            use std::io::Write;
            let mut options = std::fs::OpenOptions::new(); options.create(true).truncate(true).write(true);
            #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
            let mut file = options.open(&temporary)?;
            file.write_all(&text)?; file.sync_all()?;
            std::fs::rename(&temporary, &path)
        })();
        if let Err(error) = write_result {
            let _ = std::fs::remove_file(&temporary);
            return Err((StatusCode::INTERNAL_SERVER_ERROR, format!("相机配置保存失败，原配置保持不变：{error}")));
        }
        *current = next;
        grants.clear(); // 其他平板之前的测试全部失效，避免覆盖新配置。
        self.settings.revision.send_replace(current.revision);
        Ok(())
    }
}
pub(super) async fn save_config(State(service): State<Arc<CameraService>>, Json(request): Json<SaveRequest>) -> impl IntoResponse {
    // 文件提交与内存配置在同一把写锁下；只由明确的保存请求调用。
    match service.commit_connection(request) {
        Ok(()) => (StatusCode::OK, Json(json!({"ok": true, "message": "摄像头配置已保存并启用"}))),
        Err((code, error)) => failure(code, &error),
    }
}
