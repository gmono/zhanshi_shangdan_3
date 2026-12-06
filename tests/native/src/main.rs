//! 测试入口直接编译生产资源与同步服务，不用伪造目录或 WebSocket 响应。
#[path = "../../../src-tauri/src/map_assets.rs"]
mod map_assets;
#[path = "../../../src-tauri/src/tile_server.rs"]
mod tile_server;
#[path = "../../../src-tauri/src/relay.rs"]
mod relay;
#[path = "../../../src-tauri/src/camera.rs"]
mod camera;
#[cfg(test)]
#[path = "../../../src-tauri/src/printer.rs"]
mod printer;
#[cfg(test)]
#[path = "../../../src-tauri/src/printer_ipp.rs"]
mod printer_ipp;
#[cfg(test)]
#[path = "../../../src-tauri/src/printer_photo.rs"]
mod printer_photo;
#[cfg(test)]
#[path = "../../../src-tauri/src/printer_jobs.rs"]
mod printer_jobs;

#[tokio::main]
async fn main() {
    let args:Vec<String>=std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--camera") {
        camera::start(std::path::PathBuf::from(args.get(2).expect("缺少测试配置目录"))).await.unwrap();
        let relay = std::sync::Arc::new(relay::RelayHandle::default());
        relay::start_on(relay, "127.0.0.1:8787".parse().unwrap()).await.unwrap();
        tokio::signal::ctrl_c().await.unwrap();
        return;
    }
    assert!(args.len()>=3,"用法：exhibition-resource-test-server 原图目录 vips路径 [HTTP监听地址] [WebSocket端口]");
    let root=std::path::PathBuf::from(&args[1]);
    // 可重复 E2E 使用生产相机服务；资源入口的旧用法仍保持独立。
    if std::env::var_os("E2E_CAMERA").is_some() {
        camera::start(root.clone()).await.unwrap();
    }
    let bind=args.get(3).map(String::as_str).unwrap_or("127.0.0.1:1431");
    let address:std::net::SocketAddr=bind.parse().unwrap();
    let handle=std::sync::Arc::new(relay::RelayHandle::default());
    relay::start_on(handle,(address.ip(),args.get(4).map(|v|v.parse().unwrap()).unwrap_or(8787)).into()).await.unwrap();
    tile_server::run(root.clone(),root.join(".cache"),std::path::PathBuf::from(&args[2]),bind).await.unwrap();
}
