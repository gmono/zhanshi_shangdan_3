//! 百度云配置、鉴权和人像分割。密钥不通过同步协议或 HTTP 服务公开。
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{path::Path, time::{Duration, Instant}};
use tokio::{io::AsyncWriteExt, sync::Mutex};

const TOKEN_URL: &str = "https://aip.baidubce.com/oauth/2.0/token";
const SEGMENT_URL: &str = "https://aip.baidubce.com/rest/2.0/image-classify/v1/body_seg";
const GRANT_LIFETIME: Duration = Duration::from_secs(120);
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

// 不派生 Debug，避免凭据被意外写入日志。
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BaiduCloudConfig {
    pub version: u8,
    pub provider: String,
    pub app_id: String,
    pub api_key: String,
    pub secret_key: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigSummary {
    pub app_id: String,
    pub configured: bool,
    pub has_api_key: bool,
    pub has_secret_key: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestGrant { pub test_token: String, pub expires_in_ms: u64 }
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentedPhoto { pub photo_id: String, pub foreground_base64: String, pub person_num: u32 }
struct Grant { id: String, fingerprint: String, expires: Instant }
struct AccessToken { value: String, fingerprint: String, expires: Instant }
#[derive(Default)]
pub struct BaiduCloudService {
    grant: Mutex<Option<Grant>>,
    token: Mutex<Option<AccessToken>>,
    // 同一设备串行处理；磁盘上的 create_new 标记防止重启后重复提交同一任务。
    jobs: Mutex<()>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobRecord { image_digest: String, status: String, person_num: Option<u32>, message: Option<String> }
struct Foreground { png: Vec<u8>, person_num: u32 }

fn fingerprint(bytes: &[u8]) -> String { Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect() }
fn config_fingerprint(config: &BaiduCloudConfig) -> Result<String, String> {
    serde_json::to_vec(config).map(|bytes| fingerprint(&bytes)).map_err(|_| "配置校验失败".into())
}
fn summary(config: Option<&BaiduCloudConfig>) -> ConfigSummary {
    ConfigSummary {
        app_id: config.map(|value| value.app_id.clone()).unwrap_or_default(),
        configured: config.is_some(),
        has_api_key: config.is_some_and(|value| !value.api_key.is_empty()),
        has_secret_key: config.is_some_and(|value| !value.secret_key.is_empty()),
    }
}
fn resolve_config(mut draft: BaiduCloudConfig, saved: Option<&BaiduCloudConfig>) -> Result<BaiduCloudConfig, String> {
    if draft.version != 1 || draft.provider != "baidu" { return Err("不支持的百度云配置版本".into()); }
    draft.app_id = draft.app_id.trim().to_string();
    draft.api_key = draft.api_key.trim().to_string();
    draft.secret_key = draft.secret_key.trim().to_string();
    if draft.app_id.is_empty() || draft.app_id.len() > 32 || !draft.app_id.bytes().all(|c| c.is_ascii_digit()) {
        return Err("请输入有效的 App ID".into());
    }
    if let Some(saved) = saved.filter(|value| value.app_id == draft.app_id) {
        if draft.api_key.is_empty() { draft.api_key = saved.api_key.clone(); }
        if draft.secret_key.is_empty() { draft.secret_key = saved.secret_key.clone(); }
    }
    for (value, label) in [(&draft.api_key, "API Key"), (&draft.secret_key, "Secret Key")] {
        if value.is_empty() || value.len() > 4096 || !value.bytes().all(|c| (33..=126).contains(&c)) {
            return Err(format!("请输入有效的 {label}"));
        }
    }
    Ok(draft)
}
fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(45))
        .build().map_err(|_| "无法建立百度云安全连接".into())
}
async fn read_json(mut response: reqwest::Response, max: usize) -> Result<serde_json::Value, String> {
    if response.content_length().is_some_and(|length| length > max as u64) { return Err("百度云响应过大".into()); }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "百度云响应读取失败".to_string())? {
        if bytes.len() + chunk.len() > max { return Err("百度云响应过大".into()); }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "百度云响应格式无效".into())
}
async fn fetch_token(config: &BaiduCloudConfig) -> Result<(String, u64), String> {
    let response = http_client()?.post(TOKEN_URL)
        .header("Accept", "application/json")
        .form(&[("grant_type", "client_credentials"), ("client_id", &config.api_key), ("client_secret", &config.secret_key)])
        .send().await.map_err(|_| "百度云鉴权连接失败，请检查网络".to_string())?;
    let successful = response.status().is_success();
    let body = read_json(response, 65536).await?;
    if !successful || body.get("error").is_some() {
        return Err(match body.get("error_description").and_then(|value| value.as_str()) {
            Some("unknown client id") => "API Key 无效",
            Some("Client authentication failed") => "Secret Key 无效",
            _ => "百度云鉴权失败",
        }.into());
    }
    let token = body.get("access_token").and_then(|value| value.as_str()).filter(|value| !value.is_empty()).ok_or("百度云未返回访问令牌")?;
    let seconds = body.get("expires_in").and_then(|value| value.as_u64()).filter(|value| *value > 60).ok_or("百度云令牌有效期无效")?;
    Ok((token.to_string(), seconds.min(31_536_000)))
}

#[cfg(target_os = "ios")]
async fn read_saved() -> Result<Option<BaiduCloudConfig>, String> {
    tokio::task::spawn_blocking(|| {
        match security_framework::passwords::get_generic_password("app.radish180.sapodilla7205.baidu-cloud", "config-v1") {
            Ok(bytes) => serde_json::from_slice::<BaiduCloudConfig>(&bytes)
                .map(Some).map_err(|_| "已保存的百度云配置无效".to_string()),
            Err(error) if error.code() == -25300 => Ok(None),
            Err(_) => Err("无法读取系统钥匙串，请解锁设备后重试".into()),
        }
    }).await.map_err(|_| "安全存储读取失败".to_string())?
}
#[cfg(not(target_os = "ios"))]
async fn read_saved() -> Result<Option<BaiduCloudConfig>, String> { Err("当前设备无法使用百度云安全配置".into()) }
#[cfg(target_os = "ios")]
async fn write_saved(config: BaiduCloudConfig) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let bytes = serde_json::to_vec(&config).map_err(|_| "配置保存失败".to_string())?;
        security_framework::passwords::set_generic_password("app.radish180.sapodilla7205.baidu-cloud", "config-v1", &bytes)
            .map_err(|_| "无法写入系统钥匙串，请解锁设备后重试".to_string())
    }).await.map_err(|_| "安全存储写入失败".to_string())?
}
#[cfg(not(target_os = "ios"))]
async fn write_saved(_config: BaiduCloudConfig) -> Result<(), String> { Err("当前设备无法使用百度云安全配置".into()) }

impl BaiduCloudService {
    pub async fn get_config(&self) -> Result<ConfigSummary, String> { Ok(summary(read_saved().await?.as_ref())) }
    pub async fn test_config(&self, draft: BaiduCloudConfig) -> Result<TestGrant, String> {
        // 非 iOS 在读安全存储时直接拒绝，不会发出任何云端请求。
        let saved = read_saved().await?;
        let config = resolve_config(draft, saved.as_ref())?;
        let digest = config_fingerprint(&config)?;
        let (value, seconds) = fetch_token(&config).await?;
        let mut random = [0u8; 24];
        getrandom::fill(&mut random).map_err(|_| "无法生成测试凭据".to_string())?;
        let id = fingerprint(&random);
        *self.token.lock().await = Some(AccessToken { value, fingerprint: digest.clone(), expires: Instant::now() + Duration::from_secs(seconds - 60) });
        *self.grant.lock().await = Some(Grant { id: id.clone(), fingerprint: digest, expires: Instant::now() + GRANT_LIFETIME });
        Ok(TestGrant { test_token: id, expires_in_ms: GRANT_LIFETIME.as_millis() as u64 })
    }
    pub async fn save_config(&self, draft: BaiduCloudConfig, test_token: String) -> Result<ConfigSummary, String> {
        let saved = read_saved().await?;
        let config = resolve_config(draft, saved.as_ref())?;
        let grant = self.grant.lock().await.take().ok_or("请先测试当前配置")?;
        if grant.id != test_token || grant.expires <= Instant::now() || grant.fingerprint != config_fingerprint(&config)? {
            return Err("测试已失效，请重新测试连接".into());
        }
        let result = summary(Some(&config));
        write_saved(config).await?;
        Ok(result)
    }
    async fn access_token(&self, config: &BaiduCloudConfig) -> Result<String, String> {
        let digest = config_fingerprint(config)?;
        let mut cached = self.token.lock().await;
        if let Some(token) = cached.as_ref().filter(|token| token.fingerprint == digest && token.expires > Instant::now()) {
            return Ok(token.value.clone());
        }
        let (value, seconds) = fetch_token(config).await?;
        *cached = Some(AccessToken { value: value.clone(), fingerprint: digest, expires: Instant::now() + Duration::from_secs(seconds - 60) });
        Ok(value)
    }
    pub async fn segment_photo(&self, root: &Path, photo_id: String, photo_base64: String) -> Result<SegmentedPhoto, String> {
        if !cfg!(target_os = "ios") { return Err("仅拍照控制端可处理照片".into()); }
        if photo_id.is_empty() || photo_id.len() > 128 || !photo_id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_') { return Err("照片标识无效".into()); }
        let raw = validate_photo(&photo_base64)?;
        let image_digest = fingerprint(&raw);
        drop(raw);
        let _lock = self.jobs.lock().await;
        process_cached(root, &photo_id, &image_digest, || async {
            let config = read_saved().await?.ok_or("请先保存百度云配置")?;
            let token = self.access_token(&config).await?;
            request_foreground(&token, &photo_base64).await
        }).await
    }
}
fn validate_photo(encoded: &str) -> Result<Vec<u8>, String> {
    let url_length = encoded.len() + encoded.bytes().filter(|c| matches!(c, b'+' | b'/' | b'=')).count() * 2;
    if encoded.is_empty() || url_length > 4 * 1024 * 1024 { return Err("照片超出百度云 4 MB 编码限制".into()); }
    let bytes = STANDARD.decode(encoded).map_err(|_| "照片编码无效".to_string())?;
    if !bytes.starts_with(PNG_SIGNATURE) && !bytes.starts_with(b"\xff\xd8\xff") { return Err("请选择 JPEG 或 PNG 照片".into()); }
    Ok(bytes)
}
async fn request_foreground(token: &str, photo_base64: &str) -> Result<Foreground, String> {
    let response = http_client()?.post(SEGMENT_URL).query(&[("access_token", token)])
        .form(&[("image", photo_base64), ("type", "foreground")])
        .send().await.map_err(|_| "照片处理结果未知，请勿重复提交同一照片".to_string())?;
    let successful = response.status().is_success();
    let body = read_json(response, 32 * 1024 * 1024).await?;
    if let Some(code) = body.get("error_code").and_then(|value| value.as_i64()) {
        return Err(match code {
            4 | 17 | 18 | 19 => "百度云调用额度不足或请求受限".into(),
            6 => "人像分割权限未开通".into(),
            110 | 111 => "百度云鉴权已过期，请重新测试连接".into(),
            216100..=216103 => "照片不符合人像分割要求".into(),
            _ => format!("照片处理失败（{code}）"),
        });
    }
    if !successful { return Err("百度云照片处理失败".into()); }
    let person_num = body.get("person_num").and_then(|value| value.as_u64()).filter(|value| *value > 0 && *value <= u32::MAX as u64).ok_or("未检测到人像")? as u32;
    let foreground = body.get("foreground").and_then(|value| value.as_str()).ok_or("百度云未返回人像")?;
    let png = STANDARD.decode(foreground).map_err(|_| "人像数据无效".to_string())?;
    if !png.starts_with(PNG_SIGNATURE) { return Err("人像图片格式无效".into()); }
    Ok(Foreground { png, person_num })
}
async fn store_record(path: &Path, record: &JobRecord) -> Result<(), String> {
    let bytes = serde_json::to_vec(record).map_err(|_| "照片记录保存失败".to_string())?;
    tokio::fs::write(path, bytes).await.map_err(|_| "照片记录保存失败".into())
}
async fn process_cached<F, Fut>(root: &Path, photo_id: &str, digest: &str, process: F) -> Result<SegmentedPhoto, String>
where F: FnOnce() -> Fut, Fut: std::future::Future<Output = Result<Foreground, String>> {
    tokio::fs::create_dir_all(root).await.map_err(|_| "无法建立照片缓存".to_string())?;
    let name = fingerprint(photo_id.as_bytes());
    let marker = root.join(format!("{name}.json"));
    let png_path = root.join(format!("{name}.png"));
    let mut record = JobRecord { image_digest: digest.to_string(), status: "pending".into(), person_num: None, message: None };
    match tokio::fs::OpenOptions::new().write(true).create_new(true).open(&marker).await {
        Ok(mut file) => {
            let bytes = serde_json::to_vec(&record).map_err(|_| "照片记录保存失败".to_string())?;
            file.write_all(&bytes).await.map_err(|_| "照片记录保存失败".to_string())?;
            file.sync_all().await.map_err(|_| "照片记录保存失败".to_string())?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let bytes = tokio::fs::read(&marker).await.map_err(|_| "照片记录读取失败".to_string())?;
            let saved: JobRecord = serde_json::from_slice(&bytes).map_err(|_| "照片记录无效，请重新拍照".to_string())?;
            if saved.image_digest != digest { return Err("照片标识已被使用".into()); }
            if saved.status == "failed" { return Err(saved.message.unwrap_or_else(|| "照片处理失败，请重新拍照".into())); }
            if saved.status != "complete" { return Err("上次照片处理结果未知，请重新拍照".into()); }
            let png = tokio::fs::read(&png_path).await.map_err(|_| "人像缓存不可用，请重新拍照".to_string())?;
            if !png.starts_with(PNG_SIGNATURE) { return Err("人像缓存无效，请重新拍照".into()); }
            return Ok(SegmentedPhoto { photo_id: photo_id.into(), foreground_base64: STANDARD.encode(png), person_num: saved.person_num.unwrap_or(0) });
        }
        Err(_) => return Err("无法保存照片处理记录".into()),
    }
    match process().await {
        Ok(result) => {
            if tokio::fs::write(&png_path, &result.png).await.is_err() { return Err("照片已处理，但人像保存失败，请勿重复提交".into()); }
            record.status = "complete".into(); record.person_num = Some(result.person_num);
            store_record(&marker, &record).await?;
            Ok(SegmentedPhoto { photo_id: photo_id.into(), foreground_base64: STANDARD.encode(result.png), person_num: result.person_num })
        }
        Err(error) => {
            record.status = "failed".into(); record.message = Some(error.clone());
            store_record(&marker, &record).await?;
            Err(error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    fn config() -> BaiduCloudConfig { BaiduCloudConfig { version: 1, provider: "baidu".into(), app_id: "123456789".into(), api_key: "test-api-key".into(), secret_key: "test-secret-key".into() } }
    fn temp_root(label: &str) -> std::path::PathBuf {
        let current = std::env::current_dir().unwrap();
        let project = current.ancestors().find(|path| path.join("package.json").is_file() && path.join("src-tauri").is_dir()).unwrap_or(&current);
        project.join("tmp/baidu-cloud-test/cache-tests").join(format!("{label}-{}-{}", std::process::id(), fingerprint(format!("{:?}", Instant::now()).as_bytes())))
    }
    #[test]
    fn configuration_and_summary_do_not_expose_credentials() {
        let saved = config();
        let json = serde_json::to_string(&summary(Some(&saved))).unwrap();
        assert!(!json.contains(&saved.api_key)); assert!(!json.contains(&saved.secret_key));
        let mut draft = config(); draft.api_key.clear(); draft.secret_key.clear();
        assert!(resolve_config(draft.clone(), None).is_err());
        assert!(resolve_config(draft.clone(), Some(&saved)).is_ok());
        draft.app_id = "999".into();
        assert!(resolve_config(draft, Some(&saved)).is_err());
    }
    #[test]
    fn photo_validation_rejects_invalid_or_oversized_inputs() {
        assert!(validate_photo("data:image/png;base64,AAAA").is_err());
        assert!(validate_photo(&"/".repeat(2 * 1024 * 1024)).is_err());
        assert!(validate_photo(&STANDARD.encode(PNG_SIGNATURE)).is_ok());
    }
    #[tokio::test]
    async fn completed_photo_is_reused_after_restart_without_repeating_api() {
        let root = temp_root("completed"); let count = AtomicUsize::new(0);
        for _ in 0..2 {
            let result = process_cached(&root, "photo-1", "digest-1", || async {
                count.fetch_add(1, Ordering::SeqCst);
                Ok(Foreground { png: PNG_SIGNATURE.to_vec(), person_num: 1 })
            }).await.unwrap();
            assert_eq!(result.person_num, 1);
        }
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert!(process_cached(&root, "photo-1", "different-photo", || async { panic!("同一 ID 不得重复提交") }).await.is_err());
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
    #[tokio::test]
    async fn concurrent_requests_submit_the_same_photo_at_most_once() {
        let root = temp_root("concurrent"); let count = AtomicUsize::new(0);
        let make = || async {
            count.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(30)).await;
            Ok(Foreground { png: PNG_SIGNATURE.to_vec(), person_num: 1 })
        };
        let (first, second) = tokio::join!(process_cached(&root, "photo-same", "same-image", make), process_cached(&root, "photo-same", "same-image", make));
        assert!(first.is_ok() || second.is_ok());
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert!(process_cached(&root, "photo-same", "same-image", || async { panic!("必须重用缓存") }).await.is_ok());
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
    #[tokio::test]
    #[ignore = "需要本机凭据和明确指定的测试照片，不在 CI 自动调用付费接口"]
    async fn live_baidu_foreground_integration() {
        let config_path = std::env::var("BAIDU_CLOUD_LIVE_CONFIG").expect("未指定本机配置路径");
        let photo_path = std::env::var("BAIDU_CLOUD_LIVE_PHOTO").expect("未指定测试照片路径");
        let config: BaiduCloudConfig = serde_json::from_slice(&tokio::fs::read(config_path).await.unwrap()).expect("本机 JSON 配置无效");
        let config = resolve_config(config, None).expect("本机配置校验失败");
        let bytes = tokio::fs::read(photo_path).await.unwrap();
        let image = STANDARD.encode(&bytes);
        validate_photo(&image).expect("测试照片不符合输入要求");
        let current = std::env::current_dir().unwrap();
        let project = current.ancestors().find(|path| path.join("package.json").is_file() && path.join("src-tauri").is_dir()).expect("找不到项目根目录");
        let root = project.join("tmp/baidu-cloud-test/live-jobs");
        let attempts = AtomicUsize::new(0);
        let result = process_cached(&root, "local-integration-v1", &fingerprint(&bytes), || async {
            let (token, _) = fetch_token(&config).await?;
            attempts.fetch_add(1, Ordering::SeqCst);
            request_foreground(&token, &image).await
        }).await.expect("百度云实测失败；不会自动重试同一照片");
        assert!(result.person_num > 0);
        let png = STANDARD.decode(result.foreground_base64).unwrap();
        assert!(png.starts_with(PNG_SIGNATURE));
        tokio::fs::write(root.parent().unwrap().join("live-foreground.png"), png).await.unwrap();
        println!("百度云人像分割验证成功；检测人数：{}；本次新增人像分割请求：{}", result.person_num, attempts.load(Ordering::SeqCst));
    }
    #[tokio::test]
    async fn failed_or_uncertain_photo_is_not_automatically_retried() {
        let root = temp_root("failed"); let count = AtomicUsize::new(0);
        for _ in 0..2 {
            assert!(process_cached(&root, "photo-2", "digest-2", || async {
                count.fetch_add(1, Ordering::SeqCst); Err("网络中断".into())
            }).await.is_err());
        }
        assert_eq!(count.load(Ordering::SeqCst), 1);
        let marker = root.join(format!("{}.json", fingerprint(b"photo-3")));
        store_record(&marker, &JobRecord { image_digest: "digest-3".into(), status: "pending".into(), person_num: None, message: None }).await.unwrap();
        assert!(process_cached(&root, "photo-3", "digest-3", || async { panic!("未知结果不得自动重试") }).await.is_err());
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
}
