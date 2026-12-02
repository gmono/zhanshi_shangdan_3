//! IPP 编解码及集合属性；严格限制响应、集合层级与属性数量。
use std::time::Duration;
#[derive(Clone, Debug)]
pub enum Value { Bytes(Vec<u8>), Collection(Vec<Attribute>) }
#[derive(Clone, Debug)]
pub struct Attribute { pub name: String, pub tag: u8, pub value: Value }
impl Attribute {
    pub fn integer(name: &str, value: i32) -> Self { Self::bytes(name, 0x21, &value.to_be_bytes()) }
    pub fn text(name: &str, tag: u8, value: &str) -> Self { Self::bytes(name, tag, value.as_bytes()) }
    pub fn bytes(name: &str, tag: u8, value: &[u8]) -> Self { Self { name: name.into(), tag, value: Value::Bytes(value.into()) } }
    pub fn collection(name: &str, values: Vec<Self>) -> Self { Self { name: name.into(), tag: 0x34, value: Value::Collection(values) } }
    pub fn int(&self) -> Option<i32> { match &self.value { Value::Bytes(v) if v.len() == 4 && matches!(self.tag, 0x21 | 0x23) => Some(i32::from_be_bytes(v.as_slice().try_into().ok()?)), _ => None } }
    pub fn string(&self) -> Option<&str> { match &self.value { Value::Bytes(v) => std::str::from_utf8(v).ok(), _ => None } }
    pub fn members(&self) -> Option<&[Self]> { match &self.value { Value::Collection(v) => Some(v), _ => None } }
}
fn field(bytes: &mut Vec<u8>, tag: u8, name: &str, value: &[u8]) {
    bytes.push(tag); bytes.extend_from_slice(&(name.len() as u16).to_be_bytes()); bytes.extend_from_slice(name.as_bytes());
    bytes.extend_from_slice(&(value.len() as u16).to_be_bytes()); bytes.extend_from_slice(value);
}
fn encode(bytes: &mut Vec<u8>, attribute: &Attribute, member: bool) {
    if member { field(bytes, 0x4a, "", attribute.name.as_bytes()); }
    let name = if member { "" } else { &attribute.name };
    match &attribute.value {
        Value::Bytes(v) => field(bytes, attribute.tag, name, v),
        Value::Collection(values) => { field(bytes, 0x34, name, &[]); for value in values { encode(bytes, value, true); } field(bytes, 0x37, "", &[]); }
    }
}
pub fn request(operation: u16, uri: &str, operation_attributes: &[Attribute], job: &[Attribute]) -> Vec<u8> {
    let mut bytes = vec![1,1]; bytes.extend_from_slice(&operation.to_be_bytes()); bytes.extend_from_slice(&1_i32.to_be_bytes()); bytes.push(1);
    for attribute in [Attribute::text("attributes-charset", 0x47, "utf-8"), Attribute::text("attributes-natural-language", 0x48, "en"), Attribute::text("printer-uri", 0x45, uri)] { encode(&mut bytes, &attribute, false); }
    for attribute in operation_attributes { encode(&mut bytes, attribute, false); }
    if !job.is_empty() { bytes.push(2); for attribute in job { encode(&mut bytes, attribute, false); } }
    bytes.push(3); bytes
}
struct Reader<'a> { bytes: &'a [u8], offset: usize, count: usize }
impl<'a> Reader<'a> {
    fn take(&mut self, count: usize) -> Result<&'a [u8], String> { let value = self.bytes.get(self.offset..self.offset.checked_add(count).ok_or("打印机响应无效")?).ok_or("打印机响应不完整")?; self.offset += count; Ok(value) }
    fn sized(&mut self) -> Result<&'a [u8], String> { let length = self.take(2)?; let length = u16::from_be_bytes([length[0], length[1]]) as usize; self.take(length) }
    fn attribute(&mut self, tag: u8, depth: usize, inherited: &str) -> Result<Attribute, String> {
        self.count += 1;
        if depth > 6 || self.count > 4096 { return Err("打印机集合属性过多".into()); }
        let name = self.sized()?;
        if name.len() > 128 { return Err("打印机属性名称过长".into()); }
        let name = if name.is_empty() { inherited.to_string() } else { std::str::from_utf8(name).map_err(|_| "打印机属性无效")?.to_string() };
        if name.is_empty() { return Err("打印机属性缺少名称".into()); }
        let data = self.sized()?;
        let value = if tag == 0x34 {
            if !data.is_empty() { return Err("打印机集合属性无效".into()); }
            let mut members = Vec::new(); let mut member = String::new();
            loop {
                let tag = self.take(1)?[0];
                if tag == 0x37 { if !self.sized()?.is_empty() || !self.sized()?.is_empty() { return Err("打印机集合结束属性无效".into()); } break; }
                if tag == 0x4a {
                    if !self.sized()?.is_empty() { return Err("打印机集合成员名称无效".into()); }
                    let value = self.sized()?; if value.is_empty() || value.len() > 128 { return Err("打印机集合成员名称无效".into()); }
                    member = std::str::from_utf8(value).map_err(|_| "打印机集合成员无效")?.into();
                } else {
                    if tag <= 0x0f || member.is_empty() { return Err("打印机集合成员无效".into()); }
                    members.push(self.attribute(tag, depth + 1, &member)?);
                }
            }
            Value::Collection(members)
        } else { Value::Bytes(data.to_vec()) };
        Ok(Attribute { name, tag, value })
    }
}
pub fn parse(bytes: &[u8]) -> Result<Vec<Attribute>, String> {
    if bytes.len() < 9 || bytes.len() > 262144 || !matches!(bytes[0], 1 | 2) || bytes[4..8] != [0,0,0,1] { return Err("打印机响应无效".into()); }
    if u16::from_be_bytes([bytes[2],bytes[3]]) >= 0x100 { return Err("打印机拒绝此操作，请检查纸张、打印格式、访问权限及设备状态".into()); }
    let mut reader = Reader { bytes, offset: 8, count: 0 }; let mut name = String::new(); let mut attributes = Vec::new();
    while reader.offset < bytes.len() {
        let tag = reader.take(1)?[0];
        if tag == 3 { return Ok(attributes); }
        if tag <= 0x0f { name.clear(); continue; }
        let attribute = reader.attribute(tag, 0, &name)?; name = attribute.name.clone(); attributes.push(attribute);
    }
    Err("打印机响应不完整".into())
}
pub async fn exchange(uri: &str, body: Vec<u8>) -> Result<Vec<Attribute>, String> {
    let strict = body.get(2..4).is_some_and(|op| op == [0,2] || op == [0,4]);
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(3)).timeout(Duration::from_secs(20)).build().map_err(|_| "打印服务不可用")?;
    let mut response = client.post(super::printer::transport_url(uri)?).header("Content-Type", "application/ipp").body(body).send().await.map_err(|_| "打印机未返回确认，请检查设备后再决定是否重试，避免重复打印")?;
    if !response.status().is_success() || response.headers().get("content-type").and_then(|v| v.to_str().ok()).map(|v| v.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/ipp")) != Some(true) { return Err("打印机没有返回有效的 IPP 操作结果".into()); }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "读取打印机确认失败，请先检查设备，避免重复打印")? { if data.len() + chunk.len() > 262144 { return Err("打印机响应过大".into()); } data.extend_from_slice(&chunk); }
    let parsed = parse(&data)?;
    if strict && data.get(2..4) != Some(&[0,0]) { return Err("打印机没有完整接受照片参数，请检查纸张和打印能力，不能替换为其他规格".into()); }
    Ok(parsed)
}
pub fn find<'a>(values: &'a [Attribute], name: &str) -> Option<&'a Attribute> { values.iter().find(|v| v.name == name) }
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_trips_nested_media_and_rejects_every_truncated_collection() {
        let media = Attribute::collection("media-col", vec![Attribute::collection("media-size", vec![Attribute::integer("x-dimension",15240), Attribute::integer("y-dimension",20320)]), Attribute::integer("media-top-margin",0)]);
        let bytes = request(0, "ipp://photo.local/ipp/print", &[], &[media]);
        let parsed = parse(&bytes).unwrap(); let members = find(&parsed,"media-col").unwrap().members().unwrap();
        assert_eq!(find(members,"media-top-margin").unwrap().int(), Some(0));
        let size = find(members,"media-size").unwrap().members().unwrap(); assert_eq!(find(size,"x-dimension").unwrap().int(),Some(15240));
        for length in 0..bytes.len() { assert!(parse(&bytes[..length]).is_err()); }
    }
}
