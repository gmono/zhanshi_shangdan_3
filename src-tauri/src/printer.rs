use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, time::Duration};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PrinterConfig { pub name: String, pub uri: String }
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredPrinter { pub name: String, pub uri: String, pub model: String, pub location: String }
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities { pub name: String, pub state: String, pub accepting_jobs: bool, pub formats: Vec<String>, pub media: Vec<String> }

pub fn normalize(config: PrinterConfig) -> Result<PrinterConfig, String> {
    let config = PrinterConfig { name: config.name.trim().into(), uri: config.uri.trim().into() };
    if config.name.is_empty() || config.name.chars().count() > 160 || config.name.chars().any(char::is_control) { return Err("请输入有效的打印机名称（不超过 160 字）".into()); }
    transport_url(&config.uri)?;
    Ok(config)
}
pub fn transport_url(uri: &str) -> Result<reqwest::Url, String> {
    let invalid = || "请输入完整的 ipp:// 或 ipps:// 打印机地址，包含打印队列路径".to_string();
    if uri.len() > 2048 || uri.chars().any(char::is_whitespace) { return Err(invalid()); }
    let original = reqwest::Url::parse(uri).map_err(|_| invalid())?;
    if !matches!(original.scheme(), "ipp" | "ipps") || original.host_str().is_none() || !original.username().is_empty() || original.password().is_some() || original.query().is_some() || original.fragment().is_some() || original.path().is_empty() || original.path() == "/" { return Err(invalid()); }
    let scheme = if original.scheme() == "ipps" { "https" } else { "http" };
    // IPP 与 IPPS 的缺省端口都是 631；保留 SRV 发现的显式端口。
    let host = original.host_str().ok_or_else(invalid)?;
    let authority = if host.contains(':') && !host.starts_with('[') { format!("[{host}]") } else { host.to_string() };
    reqwest::Url::parse(&format!("{scheme}://{authority}:{}{}", original.port().unwrap_or(631), original.path())).map_err(|_| invalid())
}
fn attribute(bytes: &mut Vec<u8>, tag: u8, name: &str, value: &[u8]) {
    bytes.push(tag); bytes.extend_from_slice(&(name.len() as u16).to_be_bytes()); bytes.extend_from_slice(name.as_bytes());
    bytes.extend_from_slice(&(value.len() as u16).to_be_bytes()); bytes.extend_from_slice(value);
}
pub fn attributes_request(uri: &str) -> Vec<u8> {
    // IPP/1.1 Get-Printer-Attributes，只读能力查询，不创建打印任务。
    let mut body = vec![1, 1, 0, 0x0b, 0, 0, 0, 1, 1];
    attribute(&mut body, 0x47, "attributes-charset", b"utf-8");
    attribute(&mut body, 0x48, "attributes-natural-language", b"en");
    attribute(&mut body, 0x45, "printer-uri", uri.as_bytes());
    for (index, name) in ["printer-name", "printer-state", "printer-is-accepting-jobs", "document-format-supported", "media-supported"].iter().enumerate() {
        attribute(&mut body, 0x44, if index == 0 { "requested-attributes" } else { "" }, name.as_bytes());
    }
    body.push(3); body
}
fn take<'a>(bytes: &'a [u8], pos: &mut usize, length: usize) -> Result<&'a [u8], String> {
    let end = pos.checked_add(length).ok_or("打印机响应无效")?;
    let value = bytes.get(*pos..end).ok_or("打印机响应不完整")?; *pos = end; Ok(value)
}
fn number(bytes: &[u8], pos: &mut usize) -> Result<usize, String> {
    let value = take(bytes, pos, 2)?; Ok(u16::from_be_bytes([value[0], value[1]]) as usize)
}
pub fn parse_attributes(bytes: &[u8], fallback: &str) -> Result<Capabilities, String> {
    if bytes.len() < 9 || bytes.len() > 262144 || !matches!(bytes[0], 1 | 2) || bytes[4..8] != [0, 0, 0, 1] { return Err("打印机响应无效".into()); }
    if u16::from_be_bytes([bytes[2], bytes[3]]) >= 0x0100 { return Err("打印机拒绝读取设备信息，请确认已启用 IPP 且允许访问".into()); }
    let mut pos = 8; let mut group = 0; let mut name = String::new(); let mut ended = false;
    let mut values: BTreeMap<String, Vec<(u8, Vec<u8>)>> = BTreeMap::new();
    while pos < bytes.len() {
        let tag = take(bytes, &mut pos, 1)?[0];
        if tag == 3 { ended = true; break; }
        if tag <= 0x0f { group = tag; name.clear(); continue; }
        let length = number(bytes, &mut pos)?;
        if length > 128 { return Err("打印机属性名称过长".into()); }
        if length != 0 { name = String::from_utf8(take(bytes, &mut pos, length)?.to_vec()).map_err(|_| "打印机属性名称无效")?; }
        if name.is_empty() { return Err("打印机属性缺少名称".into()); }
        let length = number(bytes, &mut pos)?; let value = take(bytes, &mut pos, length)?;
        if group == 4 && matches!(name.as_str(), "printer-name" | "printer-state" | "printer-is-accepting-jobs" | "document-format-supported" | "media-supported") {
            let list = values.entry(name.clone()).or_default();
            if list.len() >= 256 { return Err("打印机属性数量过多".into()); }
            list.push((tag, value.to_vec()));
        }
    }
    if !ended { return Err("打印机响应不完整".into()); }
    let strings = |key: &str| -> Vec<String> { values.get(key).into_iter().flatten().filter(|(tag, _)| matches!(tag, 0x41 | 0x42 | 0x44 | 0x49)).filter_map(|(_, v)| String::from_utf8(v.clone()).ok()).filter(|s| !s.is_empty() && !s.chars().any(char::is_control)).collect() };
    let formats = strings("document-format-supported");
    let state = values.get("printer-state").and_then(|v| v.first()).filter(|(tag, v)| *tag == 0x23 && v.len() == 4).map(|(_, v)| i32::from_be_bytes([v[0], v[1], v[2], v[3]]));
    if state.is_none() || formats.is_empty() { return Err("未读取到有效的 IPP 打印机状态和文档格式".into()); }
    let accepting = values.get("printer-is-accepting-jobs").and_then(|v| v.first()).filter(|(tag, v)| *tag == 0x22 && v.len() == 1 && v[0] <= 1).map(|(_, v)| v[0] == 1).unwrap_or(false);
    Ok(Capabilities { name: strings("printer-name").into_iter().next().unwrap_or_else(|| fallback.into()), state: match state { Some(3) => "空闲", Some(4) => "处理中", Some(5) => "已停止", _ => "状态未知" }.into(), accepting_jobs: accepting, formats, media: strings("media-supported") })
}
pub async fn query(config: &PrinterConfig) -> Result<Capabilities, String> {
    let url = transport_url(&config.uri)?;
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(3)).timeout(Duration::from_secs(8)).build().map_err(|_| "打印机连接服务不可用")?;
    let mut response = client.post(url).header("Content-Type", "application/ipp").header("Accept", "application/ipp").body(attributes_request(&config.uri)).send().await.map_err(|error| if error.is_timeout() { "连接打印机超时，请检查网络和地址" } else { "无法连接打印机，请检查地址、IPP 服务及证书" })?;
    if matches!(response.status().as_u16(), 401 | 403) { return Err("打印机要求访问授权，请联系部署人员配置允许本平板访问的打印队列".into()); }
    if !response.status().is_success() || response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(|s| s.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/ipp")) != Some(true) { return Err("该地址没有返回 IPP 打印机信息，请检查打印队列路径".into()); }
    if response.content_length().is_some_and(|n| n > 262144) { return Err("打印机响应过大".into()); }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "读取打印机信息失败")? {
        if body.len() + chunk.len() > 262144 { return Err("打印机响应过大".into()); } body.extend_from_slice(&chunk);
    }
    parse_attributes(&body, &config.name)
}

#[cfg(target_os = "ios")]
#[path = "printer_discovery.rs"]
mod discovery;
#[cfg(target_os = "ios")]
pub fn discover() -> Result<Vec<DiscoveredPrinter>, String> { discovery::discover() }
#[cfg(not(target_os = "ios"))]
pub fn discover() -> Result<Vec<DiscoveredPrinter>, String> { Err("请在 iOS App 中搜索打印机".into()) }

#[cfg(test)]
mod tests {
    use super::*;
    fn response() -> Vec<u8> {
        let mut body = vec![1, 1, 0, 0, 0, 0, 0, 1, 4];
        attribute(&mut body, 0x42, "printer-name", "测试打印机".as_bytes());
        attribute(&mut body, 0x23, "printer-state", &3_i32.to_be_bytes());
        attribute(&mut body, 0x22, "printer-is-accepting-jobs", &[1]);
        attribute(&mut body, 0x49, "document-format-supported", b"application/pdf");
        attribute(&mut body, 0x49, "", b"image/jpeg");
        attribute(&mut body, 0x44, "media-supported", b"na_index-4x6-ext_6x8in"); body.push(3); body
    }
    #[test]
    fn reads_real_typed_ipp_values_and_multiple_formats() {
        let result = parse_attributes(&response(), "备用名称").unwrap();
        assert_eq!(result.name, "测试打印机"); assert_eq!(result.state, "空闲"); assert!(result.accepting_jobs);
        assert_eq!(result.formats, ["application/pdf", "image/jpeg"]); assert_eq!(result.media, ["na_index-4x6-ext_6x8in"]);
    }
    #[test]
    fn rejects_truncated_error_and_wrong_request_responses() {
        let original = response();
        for length in 0..original.len() { assert!(parse_attributes(&original[..length], "").is_err()); }
        let mut value = original.clone(); value[2] = 4; assert!(parse_attributes(&value, "").is_err());
        let mut value = original.clone(); value[7] = 2; assert!(parse_attributes(&value, "").is_err());
        assert!(parse_attributes(&[1,1,0,0,0,0,0,1,3], "").is_err());
    }
    #[tokio::test]
    #[ignore = "需要本地 CUPS IPP 测试打印机与 PRINTER_TEST_IPP_URI"]
    async fn queries_real_ipp_printer_without_submitting_a_job() {
        let uri = std::env::var("PRINTER_TEST_IPP_URI").expect("未设置 PRINTER_TEST_IPP_URI");
        let caps = query(&PrinterConfig { name: "连接验收".into(), uri }).await.unwrap();
        assert_eq!(caps.state, "空闲"); assert!(caps.accepting_jobs);
        assert!(caps.formats.iter().any(|v| v == "application/pdf"));
        assert!(caps.media.iter().any(|v| v == "na_index-4x6-ext_6x8in"));
    }
    #[test]
    fn validates_queue_uri_without_authentication_or_redirection_fields() {
        assert_eq!(transport_url("ipp://192.168.1.60/ipp/print").unwrap().as_str(), "http://192.168.1.60:631/ipp/print");
        assert_eq!(transport_url("ipps://printer.local:443/ipp/print").unwrap().as_str(), "https://printer.local/ipp/print");
        assert_eq!(transport_url("ipp://[fd00::1]:8631/ipp/print").unwrap().as_str(), "http://[fd00::1]:8631/ipp/print");
        for uri in ["http://printer/ipp/print", "ipp://user:secret@printer/ipp/print", "ipp://printer/", "ipp://printer/ipp/print?token=secret", "ipp://printer/ipp/print#x"] { assert!(transport_url(uri).is_err()); }
        let request = attributes_request("ipp://printer.local/ipp/print"); assert_eq!(&request[..8], &[1,1,0,11,0,0,0,1]); assert_eq!(request.last(), Some(&3));
    }
}
