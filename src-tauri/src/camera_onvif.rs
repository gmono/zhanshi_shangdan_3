//! ONVIF：WS-Discovery、SOAP 认证、媒体配置和镜头控制。
//! 网络与 XML 使用现有 reqwest / quick-xml，视频仍由安装包内 FFmpeg 解码。
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use quick_xml::{events::Event, Reader};
use sha1::Sha1;
use std::collections::{BTreeSet, HashSet};

const DEVICE: &str = "http://www.onvif.org/ver10/device/wsdl";
const MEDIA: &str = "http://www.onvif.org/ver10/media/wsdl";
const PTZ: &str = "http://www.onvif.org/ver20/ptz/wsdl";
const IMAGING: &str = "http://www.onvif.org/ver20/imaging/wsdl";

#[derive(Clone, Debug, Default)]
struct Node { name: String, text: String, attributes: Vec<(String, String)>, children: Vec<Node> }
impl Node {
    fn all<'a>(&'a self, name: &str, output: &mut Vec<&'a Node>) {
        if self.name == name { output.push(self); }
        for node in &self.children { node.all(name, output); }
    }
    fn find(&self, name: &str) -> Option<&Node> {
        if self.name == name { Some(self) } else { self.children.iter().find_map(|node| node.find(name)) }
    }
    fn value(&self, name: &str) -> String { self.find(name).map(|node| node.text.trim().to_owned()).unwrap_or_default() }
    fn attr(&self, name: &str) -> String { self.attributes.iter().find(|(key, _)| key == name).map(|(_, value)| value.clone()).unwrap_or_default() }
}
fn local(value: &str) -> String { value.rsplit(':').next().unwrap_or_default().into() }
fn xml(text: &str) -> Result<Node, String> {
    let mut reader = Reader::from_str(text);
    let mut stack = vec![Node::default()];
    loop {
        match reader.read_event().map_err(|_| "摄像头返回了无效 XML")? {
            Event::Start(event) | Event::Empty(event) => {
                let empty = text.as_bytes().get(reader.buffer_position() as usize - 2) == Some(&b'/');
                let mut node = Node { name: local(event.name().as_ref()), ..Node::default() };
                for attribute in event.attributes() {
                    let attribute = attribute.map_err(|_| "摄像头 XML 属性无效")?;
                    node.attributes.push((local(attribute.key.as_ref()), attribute.normalized_value(quick_xml::XmlVersion::Implicit1_0).map_err(|_| "摄像头 XML 属性无效")?.into_owned()));
                }
                if empty { stack.last_mut().unwrap().children.push(node); } else { stack.push(node); }
                if stack.len() > 64 { return Err("摄像头 XML 层数过多".into()); }
            }
            Event::End(_) => {
                if stack.len() < 2 { return Err("摄像头 XML 结构无效".into()); }
                let node = stack.pop().unwrap(); stack.last_mut().unwrap().children.push(node);
            }
            Event::Text(event) => stack.last_mut().unwrap().text.push_str(&event.xml10_content()),
            Event::CData(event) => stack.last_mut().unwrap().text.push_str(&event.xml10_content()),
            Event::GeneralRef(event) => {
                if let Some(value) = event.resolve_char_ref().map_err(|_| "摄像头 XML 转义无效")? { stack.last_mut().unwrap().text.push(value); continue; }
                let name = event.as_ref();
                let value = match name { "amp" => "&", "lt" => "<", "gt" => ">", "quot" => "\"", "apos" => "'", _ => return Err("摄像头 XML 转义无效".into()) };
                stack.last_mut().unwrap().text.push_str(value);
            }
            Event::DocType(_) => return Err("摄像头 XML 不允许外部实体".into()),
            Event::Eof => break,
            _ => {},
        }
    }
    if stack.len() != 1 { return Err("摄像头 XML 不完整".into()); }
    Ok(stack.pop().unwrap())
}
fn escape(text: &str) -> String { quick_xml::escape::escape(text).into_owned() }
fn id() -> Result<String, String> {
    let mut bytes = [0u8; 16]; getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
    let value = hex::encode(bytes);
    Ok(format!("{}-{}-{}-{}-{}", &value[..8], &value[8..12], &value[12..16], &value[16..20], &value[20..]))
}
fn endpoint(value: &str, address: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(value).map_err(|_| "摄像头服务地址无效")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str() != Some(address)
        || !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err("摄像头服务地址必须指向所选设备".into());
    }
    Ok(url)
}

pub(super) async fn discover() -> Result<Vec<Value>, String> {
    let interfaces = if_addrs::get_if_addrs().map_err(|e| format!("无法读取网卡：{e}"))?;
    let addresses: BTreeSet<_> = interfaces.into_iter().filter_map(|interface| match interface.ip() {
        std::net::IpAddr::V4(ip) if !ip.is_unspecified() => Some(ip), _ => None,
    }).collect();
    let mut tasks = tokio::task::JoinSet::new();
    for address in addresses { tasks.spawn(discover_on(address)); }
    let mut devices = Vec::new(); let mut seen = HashSet::new(); let mut errors = Vec::new(); let mut successes = 0;
    while let Some(result) = tasks.join_next().await {
        match result {
            Ok(Ok(found)) => { successes += 1; for device in found { if seen.insert(device["serviceUrl"].as_str().unwrap_or_default().to_owned()) { devices.push(device); } } },
            Ok(Err(error)) => errors.push(error), Err(error) => errors.push(error.to_string()),
        }
    }
    if successes == 0 { return Err(format!("摄像头搜索失败：{}", errors.join("；"))); }
    devices.sort_by_key(|device| device["address"].as_str().unwrap_or_default().to_owned());
    Ok(devices)
}
async fn discover_on(address: std::net::Ipv4Addr) -> Result<Vec<Value>, String> {
    let socket = std::net::UdpSocket::bind((address, 0)).map_err(|e| format!("{address}：{e}"))?;
    socket.set_nonblocking(true).map_err(|e| e.to_string())?;
    socket2::SockRef::from(&socket).set_multicast_if_v4(&address).map_err(|e| e.to_string())?;
    socket.set_multicast_ttl_v4(1).map_err(|e| e.to_string())?;
    let socket = UdpSocket::from_std(socket).map_err(|e| e.to_string())?;
    let message_id = format!("urn:uuid:{}", id()?);
    let probe = format!(r#"<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl"><s:Header><a:MessageID>{message_id}</a:MessageID><a:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</a:To><a:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</a:Action></s:Header><s:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></s:Body></s:Envelope>"#);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    let mut buffer = vec![0u8; 65535]; let mut devices = Vec::new(); let mut next_send = tokio::time::Instant::now(); let mut sent = 0;
    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => break,
            _ = tokio::time::sleep_until(next_send), if sent < 3 => {
                socket.send_to(probe.as_bytes(), "239.255.255.250:3702").await.map_err(|e| format!("{address}：{e}"))?;
                sent += 1; next_send += Duration::from_millis(650);
            }
            received = socket.recv_from(&mut buffer) => {
                let Ok((length, peer)) = received else { continue; };
                let Ok(text) = std::str::from_utf8(&buffer[..length]) else { continue; };
                let Ok(root) = xml(text) else { continue; };
                if root.value("RelatesTo") != message_id { continue; }
                let mut matches = Vec::new(); root.all("ProbeMatch", &mut matches);
                for found in matches {
                    for candidate in found.value("XAddrs").split_whitespace() {
                        let Ok(url) = reqwest::Url::parse(candidate) else { continue; };
                        let Some(ip) = url.host_str().and_then(|host| host.parse::<std::net::Ipv4Addr>().ok()) else { continue; };
                        if peer.ip() != std::net::IpAddr::V4(ip) || endpoint(candidate, &ip.to_string()).is_err() { continue; }
                        let name = found.value("Scopes").split_whitespace().find_map(|scope| scope.split("/name/").nth(1).map(|name| {
                            reqwest::Url::parse(&format!("http://local/?name={name}")).ok().and_then(|url| url.query_pairs().next().map(|(_, name)| name.into_owned())).unwrap_or_else(|| name.into())
                        })).unwrap_or_else(|| ip.to_string());
                        let path = match url.query() { Some(query) => format!("{}?{query}", url.path()), None => url.path().into() };
                        devices.push(json!({"protocol":"onvif", "name":name, "address":ip.to_string(), "onvifPort":url.port_or_known_default().unwrap_or(80), "onvifTls":url.scheme()=="https", "serviceUrl":candidate, "servicePath":path, "registered":false}));
                    }
                }
            }
        }
    }
    Ok(devices)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Profile { pub token: String, pub name: String }
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Session {
    pub stream_uri: String, pub media_url: String, pub ptz_url: String, pub imaging_url: String,
    pub profile: String, pub video_source: String, pub width: u32, pub height: u32,
    pub zoom: bool, pub focus: bool,
}
fn security(input: &settings::ConnectionInput) -> Result<String, String> {
    if input.username.is_empty() { return Ok(String::new()); }
    let mut nonce = [0u8; 20]; getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
    let created = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let mut digest = Sha1::new(); digest.update(nonce); digest.update(created.as_bytes()); digest.update(input.password.as_bytes());
    Ok(format!(r#"<wsse:Security s:mustUnderstand="1" xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd"><wsse:UsernameToken><wsse:Username>{}</wsse:Username><wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">{}</wsse:Password><wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">{}</wsse:Nonce><wsu:Created>{created}</wsu:Created></wsse:UsernameToken></wsse:Security>"#, escape(&input.username), STANDARD.encode(digest.finalize()), STANDARD.encode(nonce)))
}
async fn soap(input: &settings::ConnectionInput, target: &str, namespace: &str, operation: &str, body: &str) -> Result<Node, String> {
    let url = endpoint(target, &input.address)?;
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(5)).build().map_err(|e| e.to_string())?;
    let payload = format!(r#"<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:t="{namespace}" xmlns:tt="http://www.onvif.org/ver10/schema"><s:Header>{}</s:Header><s:Body><t:{operation}>{body}</t:{operation}></s:Body></s:Envelope>"#, security(input)?);
    let send = || client.post(url.clone()).header("Content-Type", format!("application/soap+xml; charset=utf-8; action=\"{namespace}/{operation}\"")).body(payload.clone());
    let mut response = send().send().await.map_err(|_| "无法连接摄像头服务")?;
    if response.status() == StatusCode::UNAUTHORIZED {
        let header = response.headers().get("www-authenticate").and_then(|h| h.to_str().ok()).unwrap_or_default();
        if header.starts_with("Digest ") {
            let auth = parse_digest_auth(header).map_err(|_| "摄像头认证响应无效")?;
            let uri = match url.query() { Some(query) => format!("{}?{query}", url.path()), None => url.path().into() };
            let ha1 = md5_hex(&format!("{}:{}:{}", input.username, auth.realm, input.password));
            let ha2 = md5_hex(&format!("POST:{uri}")); let cnonce = id()?;
            if auth.algorithm.as_deref().is_some_and(|algorithm| !algorithm.eq_ignore_ascii_case("MD5")) { return Err("摄像头 HTTP 认证算法不受支持".into()); }
            let qop = auth.qop.as_deref().map(|qop| qop.split(',').any(|value| value.trim() == "auth"));
            if qop == Some(false) { return Err("摄像头 HTTP 认证方式不受支持".into()); }
            let digest = if qop == Some(true) { md5_hex(&format!("{ha1}:{}:00000001:{cnonce}:auth:{ha2}", auth.nonce)) } else { md5_hex(&format!("{ha1}:{}:{ha2}", auth.nonce)) };
            // HeaderValue 拒绝换行；引号和反斜线必须转义，不能让设备字段注入认证参数。
            let quoted = |value: &str| value.replace('\\', "\\\\").replace('"', "\\\"");
            let mut authorization = format!("Digest username=\"{}\", realm=\"{}\", nonce=\"{}\", uri=\"{}\", response=\"{digest}\", algorithm=MD5", quoted(&input.username), quoted(&auth.realm), quoted(&auth.nonce), quoted(&uri));
            if qop == Some(true) { authorization.push_str(&format!(", qop=auth, nc=00000001, cnonce=\"{cnonce}\"")); }
            if let Some(opaque) = auth.opaque { authorization.push_str(&format!(", opaque=\"{}\"", quoted(&opaque))); }
            response = send().header("Authorization", authorization).send().await.map_err(|_| "无法连接摄像头服务")?;
        } else if header.to_ascii_lowercase().starts_with("basic") {
            response = send().basic_auth(&input.username, Some(&input.password)).send().await.map_err(|_| "无法连接摄像头服务")?;
        }
    }
    if matches!(response.status(), StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) { return Err("摄像头用户名或密码错误".into()); }
    let status = response.status(); let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "读取摄像头响应失败")? {
        if bytes.len() + chunk.len() > 1024 * 1024 { return Err("摄像头响应过大".into()); } bytes.extend_from_slice(&chunk);
    }
    let root = xml(std::str::from_utf8(&bytes).map_err(|_| "摄像头响应编码无效")?)?;
    if root.find("Fault").is_some() { return Err(format!("摄像头拒绝操作：{}", root.value("Text"))); }
    if !status.is_success() { return Err(format!("摄像头返回 HTTP {status}")); }
    if root.find(&format!("{operation}Response")).is_none() { return Err("摄像头返回了不匹配的操作响应".into()); }
    Ok(root)
}

pub(super) async fn connect(input: &settings::ConnectionInput) -> Result<(Session, Vec<Profile>), String> {
    let device_url = format!("{}://{}:{}{}", if input.onvif_tls {"https"} else {"http"}, input.address, input.onvif_port, input.service_path);
    let capabilities = soap(input, &device_url, DEVICE, "GetCapabilities", "<t:Category>All</t:Category>").await?;
    let media_url = capabilities.find("Media").map(|node| node.value("XAddr")).filter(|url| !url.is_empty()).ok_or("摄像头未提供 ONVIF 媒体服务")?;
    endpoint(&media_url, &input.address)?;
    let ptz_url = capabilities.find("PTZ").map(|node| node.value("XAddr")).unwrap_or_default();
    let imaging_url = capabilities.find("Imaging").map(|node| node.value("XAddr")).unwrap_or_default();
    let profiles = soap(input, &media_url, MEDIA, "GetProfiles", "").await?;
    let mut nodes = Vec::new(); profiles.all("Profiles", &mut nodes);
    let choices: Vec<Profile> = nodes.iter().filter(|node| node.find("VideoEncoderConfiguration").is_some()).map(|node| Profile { token: node.attr("token"), name: node.value("Name") }).collect();
    let selected = nodes.into_iter().find(|node| node.find("VideoEncoderConfiguration").is_some() && (input.profile_token.is_empty() || node.attr("token") == input.profile_token)).ok_or("找不到所选摄像头通道")?;
    let profile = selected.attr("token"); if profile.is_empty() { return Err("摄像头通道标识为空".into()); }
    let resolution = selected.find("VideoEncoderConfiguration").and_then(|node| node.find("Resolution")).ok_or("摄像头未提供视频尺寸")?;
    let width: u32 = resolution.value("Width").parse().map_err(|_| "摄像头视频宽度无效")?;
    let height: u32 = resolution.value("Height").parse().map_err(|_| "摄像头视频高度无效")?;
    if width == 0 || height == 0 || width > 8192 || height > 8192 || width % 2 != 0 || height % 2 != 0 || width as u64 * height as u64 > 34_000_000 { return Err("摄像头视频尺寸不受支持".into()); }
    let stream = soap(input, &media_url, MEDIA, "GetStreamUri", &format!("<t:StreamSetup><tt:Stream>RTP-Unicast</tt:Stream><tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport></t:StreamSetup><t:ProfileToken>{}</t:ProfileToken>", escape(&profile))).await?;
    let stream_uri = stream.value("Uri");
    let uri = reqwest::Url::parse(&stream_uri).map_err(|_| "摄像头取流地址无效")?;
    if !matches!(uri.scheme(), "rtsp" | "rtsps") || uri.host_str() != Some(input.address.as_str()) { return Err("摄像头取流地址必须指向所选设备".into()); }
    let mut session = Session { stream_uri, media_url, ptz_url, imaging_url, profile, video_source: selected.find("VideoSourceConfiguration").map(|node| node.value("SourceToken")).unwrap_or_default(), width, height, zoom: false, focus: false };
    if !session.ptz_url.is_empty() {
        if let Some(config) = selected.find("PTZConfiguration") {
            let token = config.attr("token");
            let options = soap(input, &session.ptz_url, PTZ, "GetConfigurationOptions", &format!("<t:ConfigurationToken>{}</t:ConfigurationToken>", escape(&token))).await;
            session.zoom = options.is_ok_and(|root| root.find("ContinuousZoomVelocitySpace").is_some());
        }
    }
    if !session.imaging_url.is_empty() && !session.video_source.is_empty() {
        let options = soap(input, &session.imaging_url, IMAGING, "GetMoveOptions", &format!("<t:VideoSourceToken>{}</t:VideoSourceToken>", escape(&session.video_source))).await;
        session.focus = options.is_ok_and(|root| root.find("Continuous").is_some());
    }
    Ok((session, choices))
}
pub(super) fn input(config: &CameraConfig) -> settings::ConnectionInput {
    settings::ConnectionInput { protocol: "onvif".into(), address: config.camera_address.clone(), sip_port: config.camera_port, device_id: config.device_id.clone(), channel_id: config.channel_id.clone(), password: config.password.clone(), onvif_port: config.onvif_port, onvif_tls:config.onvif_tls, service_path: config.service_path.clone(), username: config.username.clone(), profile_token: config.onvif.profile.clone() }
}
pub(super) fn stream_url(config: &CameraConfig) -> Result<String, String> {
    let mut url = reqwest::Url::parse(&config.onvif.stream_uri).map_err(|_| "摄像头取流地址无效")?;
    if !config.username.is_empty() { url.set_username(&config.username).map_err(|_| "摄像头用户名无效")?; url.set_password(Some(&config.password)).map_err(|_| "摄像头密码无效")?; }
    Ok(url.to_string())
}
pub(super) async fn control(config: &CameraConfig, axis: &str, action: &str, speed: u8) -> Result<(), String> {
    let input = input(config); let session = &config.onvif;
    let value = if matches!(action, "out" | "far") { -1.0 } else { 1.0 } * speed as f32 / 255.0;
    if axis == "zoom" {
        if !session.zoom { return Err("摄像头不支持变倍控制".into()); }
        let token = format!("<t:ProfileToken>{}</t:ProfileToken>", escape(&session.profile));
        if action == "stop" { soap(&input, &session.ptz_url, PTZ, "Stop", &format!("{token}<t:PanTilt>false</t:PanTilt><t:Zoom>true</t:Zoom>")).await?; }
        else { soap(&input, &session.ptz_url, PTZ, "ContinuousMove", &format!("{token}<t:Velocity><tt:Zoom x=\"{value}\"/></t:Velocity><t:Timeout>PT2S</t:Timeout>")).await?; }
    } else {
        if !session.focus { return Err("摄像头不支持焦点控制".into()); }
        let token = format!("<t:VideoSourceToken>{}</t:VideoSourceToken>", escape(&session.video_source));
        if action == "stop" { soap(&input, &session.imaging_url, IMAGING, "Stop", &token).await?; }
        else { soap(&input, &session.imaging_url, IMAGING, "Move", &format!("{token}<t:Focus><tt:Continuous><tt:Speed>{value}</tt:Speed></tt:Continuous></t:Focus>")).await?; }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn xml_handles_namespaces_empty_nodes_and_entities() {
        let root = xml("<s:Body><t:Profiles token=\"a&amp;b\"><tt:Name>前门 &amp; 大厅</tt:Name><tt:Zoom x=\"1\"/></t:Profiles></s:Body>").unwrap();
        assert_eq!(root.find("Profiles").unwrap().attr("token"), "a&b");
        assert_eq!(root.value("Name"), "前门 & 大厅"); assert!(root.find("Zoom").is_some());
    }
    #[test] fn service_must_remain_on_selected_device() {
        assert!(endpoint("http://192.168.1.50/onvif/device_service", "192.168.1.50").is_ok());
        for target in ["file:///etc/passwd", "http://other/onvif", "http://admin:secret@192.168.1.50/onvif"] { assert!(endpoint(target, "192.168.1.50").is_err()); }
    }
}
