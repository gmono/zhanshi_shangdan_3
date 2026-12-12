use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::{Arc, atomic::{AtomicU64, Ordering}}};
use tokio::{net::{TcpListener, TcpStream, UdpSocket}, sync::{mpsc, oneshot, Mutex}, task::JoinHandle, time::{interval, timeout_at, Duration, Instant, MissedTickBehavior}};
use tokio_tungstenite::{accept_async_with_config, tungstenite::{Message, protocol::WebSocketConfig}};

type Tx = mpsc::UnboundedSender<Message>;
#[cfg(not(test))]
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);
#[cfg(test)]
const HEARTBEAT_INTERVAL: Duration = Duration::from_millis(25);
#[cfg(not(test))]
const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(15);
#[cfg(test)]
const HEARTBEAT_TIMEOUT: Duration = Duration::from_millis(75);
#[derive(Default)] struct Room { state: Option<Value>, revision: u64, peers: HashMap<u64, (String, Tx)> }
#[derive(Default)] struct Relay { rooms: HashMap<String, Room>, next_id: u64 }
#[derive(Default)] pub struct RelayHandle { task: Mutex<Option<JoinHandle<()>>> }

fn valid_page(value: &str) -> bool {
    value == "comparison" || value == "camera" || value == "camera-edit" || value.strip_prefix("map-").is_some_and(|number| {
        !number.is_empty() && !number.starts_with('0') && number.len() <= 2 && number.chars().all(|ch| ch.is_ascii_digit())
    })
}

fn valid_splits(value: &Value) -> bool {
    value.as_array().is_some_and(|values| {
        values.iter().enumerate().all(|(index, value)| {
            let Some(number) = value.as_f64() else { return false };
            number.is_finite() && (0.0..=1.0).contains(&number)
                && (index == 0 || number >= values[index - 1].as_f64().unwrap_or(f64::NAN))
        })
    })
}

fn valid_camera(value: &Value) -> bool {
    let Some(center) = value.get("center").and_then(Value::as_array) else { return false };
    if center.len() != 2 || !center.iter().all(|n| n.as_f64().is_some_and(|v| v.is_finite() && v.abs() <= 1e12))
        || !value.get("zoom").and_then(Value::as_f64).is_some_and(|zoom| zoom.is_finite() && (0.0..=24.0).contains(&zoom)) { return false; }
    match value.get("space").and_then(Value::as_str) {
        None => true,
        Some("image-relative") => center.iter().all(|n| n.as_f64().is_some_and(|v| (0.0..=1.0).contains(&v))),
        Some(_) => false,
    }
}

fn valid_photo(value: &Value) -> bool {
    if value.is_null() { return true; }
    let Some(object) = value.as_object() else { return false };
    if object.len() != 3 || object.keys().any(|key| !["photoId", "resourceId", "version"].contains(&key.as_str())) { return false; }
    let hex = |text: &str, size: usize| text.len() == size && text.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase());
    if !value.get("photoId").and_then(Value::as_str).and_then(|id| id.strip_prefix("photo-")).is_some_and(|id| hex(id, 32)) { return false; }
    let Some(version) = value.get("version").and_then(Value::as_u64).filter(|number| *number <= 9_007_199_254_740_991) else { return false; };
    if value.get("resourceId").is_some_and(Value::is_null) { version == 0 }
    else { version > 0 && value.get("resourceId").and_then(Value::as_str).is_some_and(|id| hex(id, 64)) }
}

fn valid_state(value: &Value) -> bool {
    let Some(object) = value.as_object() else { return false };
    if !value.get("center").and_then(Value::as_array).is_some_and(|center| center.len() == 2 && center.iter().all(|n| n.as_f64().is_some_and(|v| v.is_finite() && v.abs() <= 1e12)))
        || !value.get("zoom").and_then(Value::as_f64).is_some_and(|zoom| zoom.is_finite() && (0.0..=24.0).contains(&zoom))
        || !value.get("showPoints").is_some_and(Value::is_boolean)
        || !value.get("comparison").is_some_and(Value::is_boolean)
        || !value.get("splits").is_some_and(valid_splits)
        || value["splits"].as_array().is_none_or(|splits| splits.len() != 2) { return false; }
    if value.get("photo").is_some_and(|photo| !valid_photo(photo)) { return false; }
    let legacy = !object.contains_key("page") && !object.contains_key("outerSplits") && !object.contains_key("innerSplits");
    if legacy { return true; }
    let Some(page) = value.get("page").and_then(Value::as_str) else { return false };
    if !valid_page(page) || value["comparison"].as_bool() != Some(page == "comparison")
        || !value.get("outerSplits").is_some_and(valid_splits) { return false; }
    let Some(inner) = value.get("innerSplits").and_then(Value::as_array) else { return false };
    if inner.len() != value["outerSplits"].as_array().unwrap().len() + 1 || !inner.iter().all(valid_splits) { return false; }
    if let Some(cameras) = value.get("mapViews") {
        let Some(cameras) = cameras.as_object() else { return false };
        if cameras.len() > 32 || cameras.iter().any(|(page, camera)| !page.strip_prefix("map-").is_some_and(|n| !n.is_empty() && !n.starts_with('0') && n.len() <= 2 && n.chars().all(|ch| ch.is_ascii_digit())) || !valid_camera(camera)) { return false; }
    }
    if let Some(cameras) = value.get("comparisonViews") {
        let Some(cameras) = cameras.as_object() else { return false };
        if cameras.len() > inner.len() || cameras.iter().any(|(place, camera)| {
            let valid_place = place.strip_prefix("place-").is_some_and(|number| {
                !number.is_empty() && !number.starts_with('0') && number.len() <= 2
                    && number.chars().all(|ch| ch.is_ascii_digit())
                    && number.parse::<usize>().is_ok_and(|index| index <= inner.len())
            });
            !valid_place || !valid_camera(camera) || camera.get("space").and_then(Value::as_str) != Some("image-relative")
        }) { return false; }
    }
    true
}

fn merge_state_patch(base: Option<&Value>, page_id: &str, patch: &Value, replace: bool) -> Option<Value> {
    if !valid_page(page_id) || !patch.is_object() { return None; }
    let fields = ["center", "zoom", "showPoints", "comparison", "page", "outerSplits", "innerSplits", "mapViews", "comparisonViews", "splits", "photo"];
    let patch_object = patch.as_object()?;
    if patch_object.keys().any(|key| !fields.contains(&key.as_str()))
        || patch.get("page").and_then(Value::as_str).is_some_and(|page| page != page_id) { return None; }
    if replace { return valid_state(patch).then(|| patch.clone()); }
    let mut next = base.filter(|state| valid_state(state))?.clone();
    let next_object = next.as_object_mut()?;
    for (key, value) in patch_object {
        if key != "innerSplits" && key != "mapViews" && key != "comparisonViews" { next_object.insert(key.clone(), value.clone()); }
    }
    if let Some(patch_views) = patch.get("mapViews") {
        if page_id == "comparison" { return None; }
        let patch_views = patch_views.as_object()?;
        if patch_views.keys().any(|key| key != page_id || !valid_camera(&patch_views[key])) { return None; }
        let views = next_object.entry("mapViews").or_insert_with(|| json!({})).as_object_mut()?;
        for (key, camera) in patch_views { views.insert(key.clone(), camera.clone()); }
    }
    if let Some(patch_splits) = patch.get("innerSplits") {
        if page_id != "comparison" { return None; }
        let patch_splits = patch_splits.as_object()?;
        let inner = next_object.get_mut("innerSplits")?.as_array_mut()?;
        for (index, splits) in patch_splits {
            if index != "0" && index.starts_with('0') { return None; }
            let index: usize = index.parse().ok()?;
            if index >= inner.len() || !valid_splits(splits) { return None; }
            inner[index] = splits.clone();
        }
    }
    if let Some(patch_views) = patch.get("comparisonViews") {
        if page_id != "comparison" { return None; }
        let patch_views = patch_views.as_object()?;
        let views = next_object.entry("comparisonViews").or_insert_with(|| json!({})).as_object_mut()?;
        for (key, camera) in patch_views { views.insert(key.clone(), camera.clone()); }
    }
    valid_state(&next).then_some(next)
}

// 状态消息在房间锁内编号与排队；RPC 结果独立关联 sourceId。
fn sync_message(mut value: Value) -> Message {
    static NEXT_MESSAGE_ID: AtomicU64 = AtomicU64::new(1);
    value["id"] = json!(NEXT_MESSAGE_ID.fetch_add(1, Ordering::Relaxed));
    Message::Text(value.to_string().into())
}

pub async fn start(handle: Arc<RelayHandle>, port: u16) -> Result<String, String> {
    start_on(handle,([0,0,0,0],port).into()).await
}

pub async fn start_on(handle:Arc<RelayHandle>, address:std::net::SocketAddr) -> Result<String,String> {
    let port=address.port();
    let mut current = handle.task.lock().await;
    if current.is_some() { return Ok(format!("ws://0.0.0.0:{port}")); }
    let listener = TcpListener::bind(address).await.map_err(|e| format!("同步服务启动失败: {e}"))?;
    let shared = Arc::new(Mutex::new(Relay::default()));
    let task = tokio::spawn(accept_loop(listener, shared));
    *current = Some(task);
    Ok(format!("ws://0.0.0.0:{port}"))
}
pub async fn stop(handle: Arc<RelayHandle>) { if let Some(task) = handle.task.lock().await.take() { task.abort(); } }

const DISCOVERY_PORT: u16 = 8789;

pub fn spawn_discovery_listener() {
    tokio::spawn(async {
        let socket = match UdpSocket::bind(("0.0.0.0", DISCOVERY_PORT)).await { Ok(s) => s, Err(_) => return };
        let mut buffer = [0u8; 512];
        while let Ok((size, peer)) = socket.recv_from(&mut buffer).await {
            if std::str::from_utf8(&buffer[..size]).ok() != Some("exhibition-discover-v1") { continue; }
            let Some(ip)=local_ip_for(&peer).await else {continue};
            let response = serde_json::json!({"service":"exhibition-display-v1","name":"展厅App","ip":ip});
            let _ = socket.send_to(response.to_string().as_bytes(), peer).await;
        }
    });
}

async fn local_ip_for(peer: &std::net::SocketAddr) -> Option<String> {
    let probe = UdpSocket::bind("0.0.0.0:0").await.ok()?;
    probe.connect(peer).await.ok()?;
    Some(probe.local_addr().ok()?.ip().to_string())
}

pub async fn discover_displays() -> Result<Vec<serde_json::Value>, String> {
    let socket = UdpSocket::bind("0.0.0.0:0").await.map_err(|e| format!("局域网搜索失败: {e}"))?;
    socket.set_broadcast(true).map_err(|e| format!("局域网搜索失败: {e}"))?;
    socket.send_to(b"exhibition-discover-v1", ("255.255.255.255", DISCOVERY_PORT)).await.map_err(|e| format!("局域网搜索失败: {e}"))?;
    let mut results = Vec::new(); let mut buffer = [0u8; 512];
    let deadline=Instant::now()+Duration::from_secs(3);
    loop {
        match timeout_at(deadline, socket.recv_from(&mut buffer)).await {
            Ok(Ok((size, peer))) => if let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(&buffer[..size]) {
                if value.get("service").and_then(Value::as_str)!=Some("exhibition-display-v1") || !peer.is_ipv4() {continue;}
                value["ip"]=json!(peer.ip().to_string());
                if !results.iter().any(|v: &Value| v["ip"]==value["ip"]) && results.len()<32 {results.push(value);}
            },
            _ => break,
        }
    }
    Ok(results)
}

async fn dispatch_rpc(owner: u64, method: &str, params: Value) -> Result<Value, String> {
    #[cfg(not(target_os = "ios"))]
    {
        if method.starts_with("resources.") { return crate::tile_server::rpc(method, params).await; }
        crate::camera::rpc(owner, method, params).await
    }
    #[cfg(target_os = "ios")]
    { let _ = (owner, method, params); Err("iOS 不提供 Windows 服务".into()) }
}

fn rpc_response(source_id: u64, result: Result<Value, String>) -> Message {
    sync_message(match result {
        Ok(result) => json!({"type":"rpc_result","sourceId":source_id,"result":result}),
        Err(error) => json!({"type":"rpc_result","sourceId":source_id,"error":error}),
    })
}

async fn accept_loop(listener: TcpListener, relay: Arc<Mutex<Relay>>) {
    while let Ok((stream, _)) = listener.accept().await {
        let state = relay.clone(); tokio::spawn(async move { let _ = handle_client(stream, state).await; });
    }
}
async fn handle_client(stream: TcpStream, relay: Arc<Mutex<Relay>>) -> Result<(), String> {
    let request = stream; let mut ws = accept_async_with_config(request, Some(WebSocketConfig::default().max_message_size(Some(24 * 1024 * 1024)).max_frame_size(Some(24 * 1024 * 1024)))).await.map_err(|e| e.to_string())?;
    // tungstenite exposes the request URI only through the handshake callback; clients send role/room as first message.
    let first = ws.next().await.ok_or("缺少连接参数")?.map_err(|e| e.to_string())?;
    let text = first.into_text().map_err(|_| "连接参数格式错误")?;
    let hello: Value = serde_json::from_str(&text).map_err(|_| "连接参数格式错误")?;
    let role = hello.get("role").and_then(Value::as_str).unwrap_or("").to_string();
    let room_id = hello.get("room").and_then(Value::as_str).unwrap_or("").to_string();
    if !["controller", "display"].contains(&role.as_str()) || room_id.len() < 8 || room_id.len() > 96 { return Err("无效的房间或角色".into()); }
    let (mut sink, mut stream) = ws.split(); let (tx, mut rx) = mpsc::unbounded_channel();
    let id = {
        let mut all = relay.lock().await;
        all.next_id += 1;
        let id = all.next_id;
        let room = all.rooms.entry(room_id.clone()).or_default();
        room.peers.insert(id, (role.clone(), tx.clone()));
        let page_id = room.state.as_ref().and_then(|state| state.get("page")).and_then(Value::as_str).unwrap_or("comparison");
        let _ = tx.send(sync_message(json!({"type":"snapshot","pageId":page_id,"state":room.state,"revision":room.revision})));
        let controllers = room.peers.values().filter(|(peer_role, _)| peer_role == "controller").count();
        let presence = sync_message(json!({
            "type": "presence",
            "pageId": page_id,
            "controller": controllers > 0,
            "controllers": controllers,
            "displays": room.peers.values().filter(|(peer_role, _)| peer_role == "display").count(),
        }));
        for (_, peer) in room.peers.values() { let _ = peer.send(presence.clone()); }
        id
    };
    #[cfg(not(target_os = "ios"))]
    let resources_task = {
        let tx = tx.clone();
        tokio::spawn(async move {
            let mut updates = crate::tile_server::subscribe();
            loop {
                let value = updates.borrow_and_update().clone();
                if tx.send(sync_message(json!({"type":"event", "topic":"resources", "value":value}))).is_err() { break; }
                if updates.changed().await.is_err() { break; }
            }
        })
    };
    let rpc_limit = Arc::new(tokio::sync::Semaphore::new(32));
    let mut rpc_tasks = tokio::task::JoinSet::new();
    let (control_tx, mut control_rx) = mpsc::channel::<(u64, Value)>(32);
    let control_task = {
        let response = tx.clone();
        tokio::spawn(async move {
            while let Some((source_id, params)) = control_rx.recv().await {
                let result = dispatch_rpc(id, "camera.control", params).await;
                if response.send(rpc_response(source_id, result)).is_err() { break; }
            }
        })
    };
    let (pong_tx, mut pong_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let (writer_stopped, mut writer_stopped_rx) = oneshot::channel();
    let writer = tokio::spawn(async move {
        let mut heartbeats = interval(HEARTBEAT_INTERVAL);
        heartbeats.set_missed_tick_behavior(MissedTickBehavior::Skip);
        heartbeats.tick().await;
        let mut sequence = 0_u64;
        let mut pending_ping: Option<(Vec<u8>, Instant)> = None;
        loop {
            tokio::select! {
                message = rx.recv() => match message {
                    Some(message) => if sink.send(message).await.is_err() { break; },
                    None => break,
                },
                pong = pong_rx.recv() => if let Some(pong) = pong {
                    if pending_ping.as_ref().is_some_and(|(payload, _)| *payload == pong) {
                        pending_ping = None;
                    }
                },
                _ = heartbeats.tick() => {
                    if pending_ping.as_ref().is_some_and(|(_, sent)| sent.elapsed() >= HEARTBEAT_TIMEOUT) {
                        break;
                    }
                    if pending_ping.is_none() {
                        sequence = sequence.wrapping_add(1);
                        let payload = sequence.to_be_bytes().to_vec();
                        if sink.send(Message::Ping(payload.clone().into())).await.is_err() { break; }
                        pending_ping = Some((payload, Instant::now()));
                    }
                }
            }
        }
        let _ = writer_stopped.send(());
    });
    loop {
        let incoming = tokio::select! {
            _ = &mut writer_stopped_rx => break,
            _ = rpc_tasks.join_next(), if !rpc_tasks.is_empty() => continue,
            incoming = stream.next() => incoming,
        };
        let Some(incoming) = incoming else {break};
        let Ok(message) = incoming else {break};
        if message.is_close() {break;}
        if let Message::Pong(payload) = message {
            let _ = pong_tx.send(payload.to_vec());
            continue;
        }
        if !message.is_text() { continue; }
        let value: Value = serde_json::from_str(message.to_text().unwrap_or("{}")).unwrap_or_default();
        if value.get("type").and_then(Value::as_str) == Some("heartbeat") {
            if let Some(source_id) = value.get("id").and_then(Value::as_u64).filter(|id| *id > 0 && *id <= 9_007_199_254_740_991) {
                let page_id = value.get("pageId").and_then(Value::as_str).filter(|page| valid_page(page)).unwrap_or("comparison");
                let _ = tx.send(sync_message(json!({"type":"heartbeat_ack","pageId":page_id,"sourceId":source_id})));
            }
            continue;
        }
        if value.get("type").and_then(Value::as_str) == Some("rpc") {
            let source_id = value.get("id").and_then(Value::as_u64).filter(|id| *id > 0 && *id <= 9_007_199_254_740_991);
            let method = value.get("method").and_then(Value::as_str).unwrap_or("").to_owned();
            let params = value.get("params").cloned().unwrap_or_else(|| json!({}));
            if let Some(source_id) = source_id {
                if method == "camera.control" {
                    if control_tx.try_send((source_id, params)).is_err() {
                        let _ = tx.send(rpc_response(source_id, Err("镜头控制队列已满".into())));
                    }
                    continue;
                }
                let response = tx.clone();
                let Ok(permit) = rpc_limit.clone().try_acquire_owned() else {
                    let _ = tx.send(sync_message(json!({"type":"rpc_result","sourceId":source_id,"error":"请求过多，请稍后重试"})));
                    continue;
                };
                rpc_tasks.spawn(async move {
                    let _permit = permit;
                    let result = dispatch_rpc(id, &method, params).await;
                    let _ = response.send(rpc_response(source_id, result));
                });
            }
            continue;
        }
        let mut all = relay.lock().await;
        if value.get("type").and_then(Value::as_str) != Some("state") { continue; }
        if let Some(room) = all.rooms.get_mut(&room_id) {
            let is_replace = value.get("replace").and_then(Value::as_bool) == Some(true) || value.get("state").is_some();
            let patch = value.get("patch").or_else(|| value.get("state")).cloned().unwrap_or_default();
            let page_id = value.get("pageId").and_then(Value::as_str)
                .or_else(|| patch.get("page").and_then(Value::as_str)).unwrap_or("comparison");
            let Some(state) = merge_state_patch(room.state.as_ref(), page_id, &patch, is_replace) else {
                let _ = tx.send(sync_message(json!({"type":"error","pageId":page_id,"message":"无效地图状态补丁或页面编号"})));
                continue;
            };
            // 状态合并、revision 和广播排队都在同一个锁内，保持房间到达顺序。
            room.state = Some(state);
            room.revision += 1;
            let mut snapshot = json!({"type":"snapshot","pageId":room.state.as_ref().and_then(|state| state.get("page")).and_then(Value::as_str).unwrap_or(page_id),"state":room.state,"revision":room.revision});
            if let Some(source_id) = value.get("id").and_then(Value::as_u64).filter(|n| *n > 0 && *n <= 9_007_199_254_740_991) {
                snapshot["sourceId"] = json!(source_id);
            }
            let payload = sync_message(snapshot);
            for (peer_id, (_, peer)) in &room.peers { if *peer_id != id { let _ = peer.send(payload.clone()); } }
            let mut acknowledgement = json!({"type":"state_ack","pageId":room.state.as_ref().and_then(|state| state.get("page")).and_then(Value::as_str).unwrap_or(page_id),"state":room.state,"revision":room.revision});
            if let Some(source_id) = value.get("id").and_then(Value::as_u64).filter(|n| *n > 0 && *n <= 9_007_199_254_740_991) {
                acknowledgement["sourceId"] = json!(source_id);
            }
            let _ = tx.send(sync_message(acknowledgement));
        }
    }
    writer.abort();
    control_task.abort();
    let _ = control_task.await;
    rpc_tasks.abort_all();
    #[cfg(not(target_os = "ios"))]
    crate::camera::stop_controls(id).await;
    #[cfg(not(target_os = "ios"))]
    resources_task.abort();
    let mut all = relay.lock().await;
    if let Some(room) = all.rooms.get_mut(&room_id) {
        room.peers.remove(&id);
        if room.peers.is_empty() { all.rooms.remove(&room_id); }
        else if let Some(room) = all.rooms.get(&room_id) {
            let controllers = room.peers.values().filter(|(peer_role, _)| peer_role == "controller").count();
            let page_id = room.state.as_ref().and_then(|state| state.get("page")).and_then(Value::as_str).unwrap_or("comparison");
            let presence = sync_message(json!({
                "type": "presence",
                "pageId": page_id,
                "controller": controllers > 0,
                "controllers": controllers,
                "displays": room.peers.values().filter(|(peer_role, _)| peer_role == "display").count(),
            }));
            for (_, peer) in room.peers.values() { let _ = peer.send(presence.clone()); }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio::{time::{sleep, timeout}, net::TcpListener};
    use tokio_tungstenite::connect_async;

    #[test]
    fn photo_state_only_contains_final_preview_reference() {
        let photo = json!({"photoId":format!("photo-{}", "a".repeat(32)), "resourceId":"b".repeat(64), "version":1});
        assert!(valid_page("camera-edit")); assert!(valid_photo(&photo));
        let mut pending = photo.clone(); pending["resourceId"] = Value::Null; pending["version"] = json!(0);
        assert!(valid_photo(&pending));
        for key in ["original", "foreground", "library", "base64", "url"] {
            let mut bad = photo.clone(); bad[key] = json!("private-image"); assert!(!valid_photo(&bad));
        }
        let seed = json!({"center":[0,0],"zoom":3,"showPoints":false,"comparison":false,"page":"camera","outerSplits":[0.3,0.7],"innerSplits":[[0],[0],[0]],"splits":[0.3,0.7]});
        let editing = merge_state_patch(Some(&seed), "camera-edit", &json!({"page":"camera-edit","comparison":false,"photo":pending}), false).unwrap();
        assert_eq!(editing["page"], "camera-edit");
        assert_eq!(merge_state_patch(Some(&editing), "camera-edit", &json!({"photo":photo}), false).unwrap()["photo"], photo);
    }

    #[test]
    fn comparison_cameras_merge_by_place_without_overwriting_splits() {
        let seed = json!({"center":[0,0],"zoom":3,"showPoints":false,"comparison":true,"page":"comparison","outerSplits":[0.333,0.667],"innerSplits":[[0.2],[0.3],[0.4]],"mapViews":{},"splits":[0.3,0.7]});
        let first = json!({"center":[0.3,0.4],"zoom":2,"space":"image-relative"});
        let second = json!({"center":[0.7,0.6],"zoom":1,"space":"image-relative"});
        let one = merge_state_patch(Some(&seed), "comparison", &json!({"comparisonViews":{"place-1":first}}), false).unwrap();
        let two = merge_state_patch(Some(&one), "comparison", &json!({"comparisonViews":{"place-2":second},"innerSplits":{"2":[0.8]}}), false).unwrap();
        assert_eq!(two["comparisonViews"], json!({"place-1":first,"place-2":second}));
        assert_eq!(two["innerSplits"], json!([[0.2],[0.3],[0.8]]));
        assert!(merge_state_patch(Some(&seed), "map-1", &json!({"comparisonViews":{"place-1":first}}), false).is_none());
        for key in ["place-0", "place-4", "place-01", "__proto__"] {
            let mut invalid = seed.clone();
            invalid["comparisonViews"] = json!({(key):first});
            assert!(!valid_state(&invalid));
        }
    }

    async fn connect_controller(address: std::net::SocketAddr) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>> {
        let (mut socket, _) = connect_async(format!("ws://{address}")).await.unwrap();
        socket.send(Message::Text(json!({"role":"controller","room":"heartbeat-test"}).to_string().into())).await.unwrap();
        socket
    }

    async fn next_message(socket: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>) -> Message {
        timeout(Duration::from_secs(2), socket.next()).await.unwrap().unwrap().unwrap()
    }

    async fn start_test_relay() -> (Arc<RelayHandle>, std::net::SocketAddr) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let handle = Arc::new(RelayHandle::default());
        start_on(handle.clone(), address).await.unwrap();
        (handle, address)
    }

    #[tokio::test]
    async fn a_controller_that_stops_answering_pings_releases_its_room_slot() {
        let (handle, address) = start_test_relay().await;
        let mut disconnected = connect_controller(address).await;
        assert!(matches!(next_message(&mut disconnected).await, Message::Text(_)));
        // Stop polling the socket to simulate a suspended iOS WebView after network loss.
        sleep(Duration::from_millis(250)).await;

        let mut reconnected = connect_controller(address).await;
        let message = next_message(&mut reconnected).await;
        assert!(matches!(message, Message::Text(_)), "stale connection blocked reconnect: {message:?}");
        stop(handle).await;
    }

    #[tokio::test]
    async fn multiple_controllers_share_the_room_and_merge_page_patches() {
        let (handle, address) = start_test_relay().await;
        let mut first = connect_controller(address).await;
        assert!(matches!(next_message(&mut first).await, Message::Text(_)));
        let mut second = connect_controller(address).await;
        assert!(matches!(next_message(&mut second).await, Message::Text(_)));
        let seed = json!({"center":[0,0],"zoom":3,"showPoints":false,"comparison":true,"page":"comparison","outerSplits":[0.5],"innerSplits":[[0.2],[0.3]],"mapViews":{},"splits":[0.3,0.7]});
        first.send(Message::Text(json!({"id":1,"type":"state","pageId":"comparison","replace":true,"patch":seed}).to_string().into())).await.unwrap();
        let received = loop {
            let Message::Text(text) = next_message(&mut second).await else { continue };
            let message: Value = serde_json::from_str(&text).unwrap();
            if message["type"] == "snapshot" && message["state"].is_object() { break message; }
        };
        assert_eq!(received["state"], seed);
        let camera = json!({"center":[0.75,0.4],"zoom":2,"space":"image-relative"});
        second.send(Message::Text(json!({"id":1,"type":"state","pageId":"map-2","patch":{"page":"map-2","comparison":false,"mapViews":{"map-2":camera}}}).to_string().into())).await.unwrap();
        let received = loop {
            let Message::Text(text) = next_message(&mut first).await else { continue };
            let message: Value = serde_json::from_str(&text).unwrap();
            if message["type"] == "snapshot" && message["state"]["page"] == "map-2" { break message; }
        };
        assert_eq!(received["state"]["mapViews"]["map-2"], camera);
        first.send(Message::Text(json!({"id":2,"type":"state","pageId":"comparison","patch":{"page":"comparison","comparison":true,"innerSplits":{"0":[0.4]}}}).to_string().into())).await.unwrap();
        let received = loop {
            let Message::Text(text) = next_message(&mut second).await else { continue };
            let message: Value = serde_json::from_str(&text).unwrap();
            if message["type"] == "snapshot" && message["state"]["page"] == "comparison" { break message; }
        };
        assert_eq!(received["state"]["innerSplits"], json!([[0.4],[0.3]]));
        assert_eq!(received["state"]["mapViews"]["map-2"], camera);
        stop(handle).await;
    }

    #[tokio::test]
    async fn application_heartbeat_is_acknowledged_with_its_source_id() {
        let (handle, address) = start_test_relay().await;
        let mut socket = connect_controller(address).await;
        assert!(matches!(next_message(&mut socket).await, Message::Text(_)));
        socket.send(Message::Text(json!({"type":"heartbeat","id":47}).to_string().into())).await.unwrap();
        loop {
            let Message::Text(text) = next_message(&mut socket).await else { continue };
            let message: Value = serde_json::from_str(&text).unwrap();
            if message["type"] == "heartbeat_ack" {
                assert_eq!(message["sourceId"], 47);
                assert!(message["id"].as_u64().is_some_and(|id| id > 0));
                break;
            }
        }
        stop(handle).await;
    }
}
