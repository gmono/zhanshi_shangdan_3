use crate::baidu_cloud::{BaiduCloudConfig, BaiduCloudService, ConfigSummary, SegmentedPhoto, TestGrant};
use tauri::{Manager, State};

#[tauri::command]
pub async fn baidu_cloud_get_config(service: State<'_, BaiduCloudService>) -> Result<ConfigSummary, String> {
    service.get_config().await
}
#[tauri::command]
pub async fn baidu_cloud_test_config(config: BaiduCloudConfig, service: State<'_, BaiduCloudService>) -> Result<TestGrant, String> {
    service.test_config(config).await
}
#[tauri::command]
pub async fn baidu_cloud_save_config(config: BaiduCloudConfig, test_token: String, service: State<'_, BaiduCloudService>) -> Result<ConfigSummary, String> {
    service.save_config(config, test_token).await
}
#[tauri::command]
pub async fn baidu_cloud_segment_photo(app: tauri::AppHandle, service: State<'_, BaiduCloudService>, photo_id: String, photo_base64: String) -> Result<SegmentedPhoto, String> {
    let root = app.path().app_local_data_dir().map_err(|_| "照片存储不可用".to_string())?.join("photo-jobs");
    service.segment_photo(&root, photo_id, photo_base64).await
}
