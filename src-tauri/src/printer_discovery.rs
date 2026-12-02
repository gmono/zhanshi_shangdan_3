// iOS 使用系统 Bonjour API；不通过 Windows 代理，不扫描固定 IP 范围。
use super::{DiscoveredPrinter, normalize, PrinterConfig};
use std::{collections::BTreeMap, ffi::{c_char, c_int, c_void, CStr, CString}, time::{Duration, Instant}};
type Service = *mut c_void;
type BrowseCallback = unsafe extern "C" fn(Service, u32, u32, i32, *const c_char, *const c_char, *const c_char, *mut c_void);
type ResolveCallback = unsafe extern "C" fn(Service, u32, u32, i32, *const c_char, *const c_char, u16, u16, *const u8, *mut c_void);
// iOS 的 DNS-SD 符号由 libSystem 重导出，SDK 不提供独立 libdns_sd。
#[link(name = "System")]
unsafe extern "C" {
    fn DNSServiceBrowse(service: *mut Service, flags: u32, interface: u32, kind: *const c_char, domain: *const c_char, callback: BrowseCallback, context: *mut c_void) -> i32;
    fn DNSServiceResolve(service: *mut Service, flags: u32, interface: u32, name: *const c_char, kind: *const c_char, domain: *const c_char, callback: ResolveCallback, context: *mut c_void) -> i32;
    fn DNSServiceRefSockFD(service: Service) -> c_int;
    fn DNSServiceProcessResult(service: Service) -> i32;
    fn DNSServiceRefDeallocate(service: Service);
}
#[repr(C)]
struct PollFd { fd: c_int, events: i16, revents: i16 }
unsafe extern "C" { fn poll(fds: *mut PollFd, count: u32, timeout: c_int) -> c_int; }
struct Handle(Service);
impl Drop for Handle { fn drop(&mut self) { unsafe { DNSServiceRefDeallocate(self.0) }; } }
#[derive(Clone)]
struct Found { name: String, kind: String, domain: String, interface: u32 }
#[derive(Default)]
struct BrowseState { found: BTreeMap<String, Found>, error: Option<i32> }
unsafe fn text(value: *const c_char) -> String {
    if value.is_null() { String::new() } else { unsafe { CStr::from_ptr(value) }.to_string_lossy().into_owned() }
}
unsafe extern "C" fn browsed(_: Service, flags: u32, interface: u32, error: i32, name: *const c_char, kind: *const c_char, domain: *const c_char, context: *mut c_void) {
    let state = unsafe { &mut *(context as *mut BrowseState) };
    if error != 0 { state.error = Some(error); return; }
    let found = Found { name: unsafe { text(name) }, kind: unsafe { text(kind) }, domain: unsafe { text(domain) }, interface };
    let key = format!("{}|{}|{}|{}", found.name, found.kind, found.domain, interface);
    if flags & 2 == 0 { state.found.remove(&key); }
    else if state.found.len() < 64 { state.found.insert(key, found); }
}
struct ResolveState { name: String, secure: bool, done: bool, printer: Option<DiscoveredPrinter> }
unsafe extern "C" fn resolved(_: Service, _: u32, _: u32, error: i32, _: *const c_char, target: *const c_char, port: u16, length: u16, record: *const u8, context: *mut c_void) {
    let state = unsafe { &mut *(context as *mut ResolveState) }; state.done = true;
    if error != 0 || target.is_null() || record.is_null() || port == 0 { return; }
    let data = unsafe { std::slice::from_raw_parts(record, length as usize) };
    let mut fields = BTreeMap::new(); let mut offset = 0;
    while offset < data.len() {
        let length = data[offset] as usize; offset += 1;
        let Some(value) = data.get(offset..offset + length) else { return; }; offset += length;
        if let Ok(value) = std::str::from_utf8(value) {
            if let Some((key, value)) = value.split_once('=') { fields.insert(key.to_ascii_lowercase(), value.to_string()); }
        }
    }
    let Some(queue) = fields.get("rp").filter(|value| !value.is_empty() && value.len() <= 1024 && !value.chars().any(char::is_control)) else { return; };
    let host = unsafe { text(target) };
    if host.len() > 255 || !host.to_ascii_lowercase().ends_with(".local.") { return; }
    let scheme = if state.secure { "ipps" } else { "ipp" };
    let Ok(mut uri) = reqwest::Url::parse(&format!("{scheme}://{}:{}", host.trim_end_matches('.'), u16::from_be(port))) else { return; };
    uri.set_path(&format!("/{}", queue.trim_start_matches('/')));
    let Ok(config) = normalize(PrinterConfig { name: state.name.clone(), uri: uri.to_string() }) else { return; };
    state.printer = Some(DiscoveredPrinter { name: config.name, uri: config.uri, model: fields.remove("ty").unwrap_or_default(), location: fields.remove("note").unwrap_or_default() });
}
fn process(handles: &[Handle], milliseconds: i32) -> Result<(), String> {
    let mut fds: Vec<_> = handles.iter().map(|h| PollFd { fd: unsafe { DNSServiceRefSockFD(h.0) }, events: 1, revents: 0 }).collect();
    if fds.iter().any(|fd| fd.fd < 0) { return Err("打印机搜索连接已关闭".into()); }
    let count = unsafe { poll(fds.as_mut_ptr(), fds.len() as u32, milliseconds) };
    if count < 0 { return Err("打印机搜索被中断，请重试".into()); }
    for (handle, fd) in handles.iter().zip(fds) {
        if fd.revents & 1 != 0 && unsafe { DNSServiceProcessResult(handle.0) } != 0 { return Err("读取打印机搜索结果失败".into()); }
        if fd.revents & (8 | 16 | 32) != 0 { return Err("打印机搜索连接异常".into()); }
    }
    Ok(())
}
pub fn discover() -> Result<Vec<DiscoveredPrinter>, String> {
    let mut state = BrowseState::default(); let mut handles = Vec::new();
    for kind in ["_ipp._tcp", "_ipps._tcp"] {
        let kind = CString::new(kind).unwrap(); let domain = c"local."; let mut service = std::ptr::null_mut();
        let error = unsafe { DNSServiceBrowse(&mut service, 0, 0, kind.as_ptr(), domain.as_ptr(), browsed, &mut state as *mut _ as *mut c_void) };
        if error != 0 { return Err("无法搜索打印机，请允许 App 访问局域网后重试".into()); }
        handles.push(Handle(service));
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline { process(&handles, 150)?; if state.error.is_some() { return Err("打印机搜索不可用，请检查局域网权限和 Wi-Fi".into()); } }
    drop(handles);
    let mut states: Vec<Box<ResolveState>> = Vec::new(); let mut handles = Vec::new();
    for found in state.found.into_values() {
        let (Ok(name), Ok(kind), Ok(domain)) = (CString::new(found.name.clone()), CString::new(found.kind.clone()), CString::new(found.domain)) else { continue; };
        let mut state = Box::new(ResolveState { name: found.name, secure: found.kind.starts_with("_ipps."), done: false, printer: None });
        let mut service = std::ptr::null_mut();
        let error = unsafe { DNSServiceResolve(&mut service, 0, found.interface, name.as_ptr(), kind.as_ptr(), domain.as_ptr(), resolved, &mut *state as *mut _ as *mut c_void) };
        if error == 0 { handles.push(Handle(service)); states.push(state); }
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    while !handles.is_empty() && states.iter().any(|s| !s.done) && Instant::now() < deadline { process(&handles, 150)?; }
    // 回调中的指针在服务释放前始终有效。
    drop(handles);
    let mut printers = BTreeMap::new();
    for state in states { if let Some(printer) = state.printer { printers.entry(printer.uri.clone()).or_insert(printer); } }
    Ok(printers.into_values().collect())
}
