//! Windows 只接收 iOS 已合成的最终 JPEG；不接收图片库/透明前景，不调用任何云 API。
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::VecDeque, sync::{Mutex, OnceLock}};

const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_PREVIEWS: usize = 16;
static STORE: OnceLock<Mutex<VecDeque<(String, Vec<u8>)>>> = OnceLock::new();
fn store() -> &'static Mutex<VecDeque<(String, Vec<u8>)>> { STORE.get_or_init(Mutex::default) }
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
pub fn publish(params: Value) -> Result<Value, String> {
    if params["contentType"] != "image/jpeg" || params["kind"] != "final-composite" { return Err("仅接收 iOS 合成的 JPEG 预览图".into()); }
    let encoded = params["data"].as_str().ok_or("预览图数据无效")?;
    if encoded.len() > MAX_BYTES.div_ceil(3) * 4 { return Err("预览图过大".into()); }
    let body = STANDARD.decode(encoded).map_err(|_| "预览图数据无效")?;
    if body.len() > MAX_BYTES || dimensions(&body) != Some((2400, 1800)) { return Err("仅接收 iOS 合成的 2400×1800 JPEG 预览图".into()); }
    let id = format!("{:x}", Sha256::digest(&body));
    let mut images = store().lock().unwrap_or_else(|error| error.into_inner());
    if !images.iter().any(|(key, _)| key == &id) {
        images.push_back((id.clone(), body));
        while images.len() > MAX_PREVIEWS { images.pop_front(); }
    }
    Ok(json!({"resourceId": id}))
}
pub fn read(params: Value) -> Result<Value, String> {
    let id = params["resourceId"].as_str().ok_or("照片编号无效")?;
    if id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()) { return Err("照片编号无效".into()); }
    let images = store().lock().unwrap_or_else(|error| error.into_inner());
    let (_, bytes) = images.iter().find(|(key, _)| key == id).ok_or("照片预览已过期")?;
    Ok(json!({"contentType":"image/jpeg", "data": STANDARD.encode(bytes)}))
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
