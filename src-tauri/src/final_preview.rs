//! Windows 只接收 iOS 已合成的最终 JPEG；不接收图片库/透明前景，不调用任何云 API。
use axum::{body::Bytes, extract::{DefaultBodyLimit, Path, State}, http::{HeaderMap, StatusCode}, response::IntoResponse, routing::{get, post}, Json, Router};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{collections::VecDeque, sync::{Arc, Mutex}};

const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_PREVIEWS: usize = 16;
type Store = Arc<Mutex<VecDeque<(String, Vec<u8>)>>>;

pub fn router() -> Router {
    Router::new().route("/photo-preview", post(receive)).route("/photo-preview/{id}", get(read))
        .layer(DefaultBodyLimit::max(MAX_BYTES)).with_state(Store::default())
}
fn dimensions(bytes: &[u8]) -> Option<(u16, u16)> {
    if !bytes.starts_with(&[0xff, 0xd8]) || !bytes.ends_with(&[0xff, 0xd9]) { return None; }
    let mut offset = 2;
    while offset + 4 < bytes.len() {
        if bytes[offset] != 0xff { return None; }
        while bytes.get(offset) == Some(&0xff) { offset += 1; }
        let marker = *bytes.get(offset)?; offset += 1;
        if matches!(marker, 0xd9 | 0xda) { return None; }
        if marker == 1 || (0xd0..=0xd7).contains(&marker) { continue; }
        let length = u16::from_be_bytes([*bytes.get(offset)?, *bytes.get(offset + 1)?]) as usize;
        if length < 2 || offset + length > bytes.len() { return None; }
        if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
            if length < 8 || bytes[offset + 7] != 3 { return None; }
            return Some((u16::from_be_bytes([bytes[offset + 5], bytes[offset + 6]]), u16::from_be_bytes([bytes[offset + 3], bytes[offset + 4]])));
        }
        offset += length;
    }
    None
}
async fn receive(State(store): State<Store>, headers: HeaderMap, body: Bytes) -> impl IntoResponse {
    if headers.get("content-type").and_then(|v| v.to_str().ok()) != Some("image/jpeg")
        || headers.get("x-photo-kind").and_then(|v| v.to_str().ok()) != Some("final-composite")
        || body.len() > MAX_BYTES || dimensions(&body) != Some((2400, 1800)) {
        return (StatusCode::BAD_REQUEST, Json(json!({"message":"仅接收 iOS 合成的 2400×1800 JPEG 预览图"}))).into_response();
    }
    let id = format!("{:x}", Sha256::digest(&body));
    let mut images = store.lock().unwrap_or_else(|error| error.into_inner());
    if !images.iter().any(|(key, _)| key == &id) {
        images.push_back((id.clone(), body.to_vec()));
        while images.len() > MAX_PREVIEWS { images.pop_front(); }
    }
    (StatusCode::OK, Json(json!({"resourceId":id}))).into_response()
}
async fn read(State(store): State<Store>, Path(id): Path<String>) -> impl IntoResponse {
    if id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()) { return StatusCode::NOT_FOUND.into_response(); }
    let data = store.lock().unwrap_or_else(|error| error.into_inner()).iter().find(|(key, _)| key == &id).map(|(_, bytes)| bytes.clone());
    match data {
        Some(bytes) => ([("content-type", "image/jpeg"), ("cache-control", "no-store")], bytes).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_final_rgb_photo_dimensions_are_accepted() {
        let jpeg = [0xff,0xd8,0xff,0xc0,0,17,8,7,8,9,96,3,1,0x11,0,2,0x11,0,3,0x11,0,0xff,0xd9];
        assert_eq!(dimensions(&jpeg), Some((2400,1800)));
        assert_eq!(dimensions(b"original.jpg"), None);
        assert_eq!(dimensions(&[137,80,78,71,13,10,26,10]), None);
        assert_eq!(dimensions(&jpeg[..12]), None);
    }
}
