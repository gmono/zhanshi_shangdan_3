//! 地图处理、瓦片读取与通知都复用同步 WebSocket，不再监听资源 HTTP 端口。
use serde_json::{json,Value};
use std::{path::PathBuf,sync::{Arc,RwLock,OnceLock}};
use tokio::sync::watch;
use base64::{engine::general_purpose::STANDARD, Engine};

static UPDATES: OnceLock<watch::Sender<Value>> = OnceLock::new();
static CACHE: OnceLock<RwLock<Option<PathBuf>>> = OnceLock::new();
fn updates() -> &'static watch::Sender<Value> {
    UPDATES.get_or_init(|| watch::channel(json!({"catalog":null,"progress":{"phase":"starting","completed":0,"total":0,"elapsedMs":0,"message":"正在启动地图处理服务"}})).0)
}
pub fn subscribe() -> watch::Receiver<Value> { updates().subscribe() }
#[derive(Clone)]
pub struct Assets { snapshot:Arc<RwLock<Value>> }
impl Assets {
    fn publish(&self, progress:Value, catalog:Option<Value>) {
        let mut snapshot=self.snapshot.write().unwrap();
        *snapshot=json!({"progress":progress,"catalog":catalog});
        updates().send_replace(snapshot.clone());
    }
}
pub async fn rpc(method: &str, params: Value) -> Result<Value,String> {
    if method == "resources.snapshot" { return Ok(updates().borrow().clone()); }
    if method != "resources.tile" { return Err("未知的地图资源请求".into()); }
    let path = params["path"].as_str().ok_or("瓦片路径无效")?;
    let path = path.split('?').next().unwrap_or("").strip_prefix("/zoomify/").ok_or("瓦片路径无效")?;
    let parts: Vec<_> = path.split('/').collect();
    if parts.len() != 3 || parts[0].is_empty() || !parts[0].bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        || !parts[1].strip_prefix("TileGroup").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        || !parts[2].strip_suffix(".jpg").is_some_and(|n| {let values:Vec<_>=n.split('-').collect(); values.len()==3 && values.iter().all(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))}) { return Err("瓦片路径无效".into()); }
    let cache = CACHE.get_or_init(RwLock::default).read().unwrap().clone().ok_or("地图资源尚未准备")?;
    let root = tokio::fs::canonicalize(cache).await.map_err(|_| "地图缓存目录不可用")?;
    let target = tokio::fs::canonicalize(root.join(path)).await.map_err(|_| "瓦片不存在")?;
    if !target.starts_with(&root) { return Err("瓦片路径无效".into()); }
    let meta = tokio::fs::metadata(&target).await.map_err(|_| "瓦片读取失败")?;
    if meta.len() > 2*1024*1024 { return Err("瓦片过大".into()); }
    let bytes = tokio::fs::read(target).await.map_err(|_| "瓦片读取失败")?;
    Ok(json!({"contentType":"image/jpeg","data":STANDARD.encode(bytes)}))
}
pub async fn run(root:PathBuf,cache:PathBuf,vips:PathBuf) -> Result<(),String> {
    *CACHE.get_or_init(RwLock::default).write().unwrap()=Some(cache.clone());
    let state=Assets{snapshot:Arc::new(RwLock::new(json!({"catalog":null,"progress":{"phase":"starting","completed":0,"total":0,"elapsedMs":0,"sourcePath":root,"processorPath":vips,"message":"正在启动地图处理服务"}})))};
    updates().send_replace(state.snapshot.read().unwrap().clone());
    let worker=state.clone();let worker_cache=cache.clone();
    tokio::spawn(async move {
      loop {
        let source=root.clone();let cache=worker_cache.clone();let processor=vips.clone();let updates=worker.clone();
        let result=tokio::task::spawn_blocking(move||{
            std::fs::create_dir_all(&source).map_err(|e|format!("无法创建地图资源目录：{}\n系统错误：{e}",source.display()))?;
            std::fs::create_dir_all(&cache).map_err(|e|format!("无法创建地图缓存目录：{}\n系统错误：{e}",cache.display()))?;
            let ready=std::cell::RefCell::new(None);
            let catalog=crate::map_assets::prepare_with_progress(&source,&cache,&processor,&|value|{
                // 完成状态与目录必须在同一条通知中发布。
                if value["phase"]=="ready" {*ready.borrow_mut()=Some(value);}else{updates.publish(value,None);}
            })?;
            Ok::<_,String>((ready.into_inner().ok_or("地图处理未报告完成状态")?,catalog))
        }).await.unwrap_or_else(|error|Err(format!("地图处理任务异常：{error}")));
        match result {
            Ok((progress,catalog))=>{worker.publish(progress,Some(catalog));break;}
            Err(error)=>{
                let mut progress=worker.snapshot.read().unwrap()["progress"].clone();
                progress["phase"]=json!("error");progress["message"]=json!("地图准备失败，修复文件后自动重试");progress["error"]=json!(error);
                progress["logPath"]=json!(worker_cache.join("资源处理记录.txt"));
                worker.publish(progress,None);
                let log_path=worker_cache.join("资源处理记录.txt");
                let _=tokio::task::spawn_blocking(move||std::fs::write(log_path,error)).await;
            }
        }
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
      }
    });
    std::future::pending::<()>().await;
    Ok(())
}
