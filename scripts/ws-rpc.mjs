// 验收工具复用一条 WebSocket：关联 RPC 响应，并接收同一连接上的通知。
import { WebSocket } from 'ws';
export function connectRpc(url, { onEvent = () => {}, room = 'exhibition-rpc-verification', role = 'controller' } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { maxPayload: 24 * 1024 * 1024 });
    const pending = new Map(); let nextId = 1, ready = false;
    const timer = setTimeout(() => { reject(Error(`同步握手超时：${url}`)); ws.terminate(); }, 3000);
    const connection = {
      call(method, params = {}, timeout = 15000) {
        if (ws.readyState !== WebSocket.OPEN) return Promise.reject(Error('同步连接已断开'));
        const id = ++nextId;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => { pending.delete(id); reject(Error(`RPC 超时：${method}`)); }, timeout);
          pending.set(id, { resolve, reject, timer });
          ws.send(JSON.stringify({ type: 'rpc', id, pageId: 'comparison', method, params }));
        });
      },
      close() { ws.terminate(); },
      socket: ws,
    };
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', id: nextId, pageId: 'comparison', room, role })));
    ws.on('message', data => {
      const value = JSON.parse(String(data));
      if (value.type === 'snapshot' && !ready) { ready = true; clearTimeout(timer); resolve(connection); }
      if (value.type === 'event') onEvent(value.topic, value.value);
      if (value.type !== 'rpc_result') return;
      const request = pending.get(value.sourceId); if (!request) return;
      pending.delete(value.sourceId); clearTimeout(request.timer);
      if (value.error) request.reject(Error(value.error)); else request.resolve(value.result);
    });
    ws.on('error', error => { if (!ready) { clearTimeout(timer); reject(error); } });
    ws.on('close', () => {
      clearTimeout(timer); if (!ready) reject(Error(`同步握手中断：${url}`));
      for (const request of pending.values()) { clearTimeout(request.timer); request.reject(Error('同步连接已断开')); }
      pending.clear();
    });
  });
}
