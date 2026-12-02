use crate::printer::{self, PrinterConfig};
use serde::Serialize;
use crate::printer_jobs::{JobRecord, read as read_job, update as update_job};
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, sync::Mutex, time::{Duration, Instant}};
use tauri::Manager;

#[derive(Default)]
pub struct PrinterService {
    grants: Mutex<BTreeMap<String, Grant>>,
    searching: std::sync::atomic::AtomicBool,
    printing: std::sync::atomic::AtomicBool,
}
struct Grant { config: PrinterConfig, expires: Instant }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult { test_token: String, expires_in_ms: u64, capabilities: printer::Capabilities }
fn controller_only() -> Result<(), String> {
    if cfg!(target_os = "ios") { Ok(()) } else { Err("打印机连接仅限 iOS App".into()) }
}
fn path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    app.path().app_data_dir().map(|p| p.join("printer-connection.json")).map_err(|_| "无法访问打印机设置存储".into())
}
#[tauri::command]
pub async fn printer_get_config(app: tauri::AppHandle) -> Result<Option<PrinterConfig>, String> {
    controller_only()?;
    match tokio::fs::read(path(&app)?).await {
        Ok(data) => {
            if data.len() > 8192 { return Err("保存的打印机设置无效，请重新配置".into()); }
            let config = serde_json::from_slice(&data).map_err(|_| "保存的打印机设置无效，请重新配置")?;
            printer::normalize(config).map(Some)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("读取打印机设置失败".into()),
    }
}
#[tauri::command]
pub async fn printer_discover(service: tauri::State<'_, PrinterService>) -> Result<Vec<printer::DiscoveredPrinter>, String> {
    controller_only()?;
    use std::sync::atomic::Ordering;
    if service.searching.swap(true, Ordering::AcqRel) { return Err("正在搜索打印机，请稍候".into()); }
    let result = tokio::task::spawn_blocking(printer::discover).await.map_err(|_| "打印机搜索未能完成，请重试".to_string());
    service.searching.store(false, Ordering::Release);
    result?
}
#[tauri::command]
pub async fn printer_test_connection(config: PrinterConfig, service: tauri::State<'_, PrinterService>) -> Result<TestResult, String> {
    controller_only()?;
    let config = printer::normalize(config)?;
    let capabilities = printer::query(&config).await?;
    let mut random = [0_u8; 16]; getrandom::fill(&mut random).map_err(|_| "无法创建保存凭据，请重试")?;
    let test_token = random.iter().map(|v| format!("{v:02x}")).collect::<String>();
    let mut grants = service.grants.lock().map_err(|_| "打印机设置服务繁忙")?;
    grants.retain(|_, grant| grant.expires > Instant::now());
    if grants.len() >= 8 { grants.clear(); }
    grants.insert(test_token.clone(), Grant { config, expires: Instant::now() + Duration::from_secs(120) });
    Ok(TestResult { test_token, expires_in_ms: 120000, capabilities })
}
#[tauri::command]
pub async fn printer_save_config(config: PrinterConfig, test_token: String, app: tauri::AppHandle, service: tauri::State<'_, PrinterService>) -> Result<PrinterConfig, String> {
    controller_only()?;
    let config = printer::normalize(config)?;
    let path = path(&app)?;
    // 消费一次测试凭据并同步完成短小原子写入，防止两个保存操作反序覆盖。
    let mut grants = service.grants.lock().map_err(|_| "打印机设置服务繁忙")?;
    let grant = grants.remove(&test_token).ok_or("请重新测试当前打印机后保存")?;
    if grant.config != config || grant.expires <= Instant::now() { return Err("打印机设置已变更或测试已过期，请重新测试".into()); }
    let parent = path.parent().ok_or("打印机设置路径无效")?;
    std::fs::create_dir_all(parent).map_err(|_| "无法创建打印机设置目录")?;
    let data = serde_json::to_vec(&config).map_err(|_| "打印机设置无效")?;
    let temporary = path.with_extension("json.pending");
    std::fs::write(&temporary, data).map_err(|_| "保存打印机设置失败")?;
    std::fs::rename(&temporary, &path).map_err(|_| "保存打印机设置失败")?;
    Ok(config)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobView { ticket: String, state: String, message: String, can_query: bool }
fn job_view(job: &JobRecord) -> JobView {
    let message = match job.state.as_str() {
        "submitted" => "任务已提交，等待打印机处理", "processing" => "打印机正在处理任务",
        "completed" => "打印机报告任务完成，请检查实际出纸", "canceled" => "打印任务已取消",
        "failed" => "打印任务已中止，请检查打印机", _ => "未确认打印结果，请先检查打印机，避免重复打印",
    };
    JobView { ticket: job.ticket.clone(), state: job.state.clone(), message: message.into(), can_query: job.job_id.is_some() }
}
fn job_path(app: &tauri::AppHandle, ticket: &str) -> Result<std::path::PathBuf,String> {
    if ticket.len()!=38 || !ticket.starts_with("print-") || !ticket[6..].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) { return Err("打印任务标识无效".into()); }
    Ok(app.path().app_data_dir().map_err(|_| "打印记录存储不可用")?.join("printer-jobs").join(format!("{ticket}.json")))
}
struct PrintingGuard<'a>(&'a std::sync::atomic::AtomicBool);
impl Drop for PrintingGuard<'_> { fn drop(&mut self) { self.0.store(false,std::sync::atomic::Ordering::Release); } }
#[tauri::command]
pub async fn printer_print_photo(request_id: String, jpeg_base64: String, app: tauri::AppHandle, service: tauri::State<'_,PrinterService>) -> Result<JobView,String> {
    controller_only()?;
    use std::sync::atomic::Ordering;
    if service.printing.swap(true,Ordering::AcqRel) { return Err("正在提交打印，请稍候".into()); }
    let _guard=PrintingGuard(&service.printing);
    let path=job_path(&app,&request_id)?;
    if jpeg_base64.len()>12*1024*1024 { return Err("打印照片过大".into()); }
    let jpeg=STANDARD.decode(jpeg_base64).map_err(|_| "打印照片数据无效")?;
    let digest=format!("{:x}",Sha256::digest(&jpeg));
    if path.exists() {
        let job=read_job(&path)?;
        if job.digest!=digest { return Err("打印任务与照片不一致，请勿复用任务标识".into()); }
        return Ok(job_view(&job));
    }
    let config=printer_get_config(app.clone()).await?.ok_or("请先在设置的打印机页签中搜索、测试并保存打印机")?;
    let body=crate::printer_photo::prepare(&config,&jpeg).await?;
    let mut job=JobRecord { ticket:request_id, config, digest, job_id:None, state:"unknown".into() };
    // 在可能出纸的 POST 之前持久写入独占标记；结果不明确时绝不自动重发。
    crate::printer_jobs::reserve(&path,&job)?;
    if let Ok(id)=crate::printer_photo::submit(&job.config.uri,body).await {
        job.job_id=Some(id); job.state="submitted".into();
        if update_job(&path,&job).is_err() { job.state="unknown".into(); }
    }
    Ok(job_view(&job))
}
#[tauri::command]
pub async fn printer_get_job(ticket: String, app: tauri::AppHandle) -> Result<JobView,String> {
    controller_only()?;
    let path=job_path(&app,&ticket)?; let mut job=read_job(&path)?;
    if let Some(id)=job.job_id {
        printer::normalize(job.config.clone())?;
        job.state=match crate::printer_photo::status(&job.config.uri,id).await { Ok((state,_))=>state.into(),Err(_)=>"unknown".into() };
        update_job(&path,&job)?;
    }
    Ok(job_view(&job))
}
