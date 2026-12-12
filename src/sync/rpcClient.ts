export type Rpc = <T>(method: string, params?: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal) => Promise<T>;
type Pending = { resolve: (value: unknown) => void; reject: (reason: Error) => void; cleanup: () => void };

// 同步、RPC、资源通知共享 useSync 创建的唯一 WebSocket；此类不创建连接。
export class RpcClient {
  private send?: (method: string, params: Record<string, unknown>) => number;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, Set<(value: unknown) => void>>();
  private tiles: Array<{ run: () => void; reject: (reason: Error) => void; cleanup: () => void }> = [];
  private activeTiles = 0;
  connect(send: (method: string, params: Record<string, unknown>) => number) { this.send = send; this.notify('transport', { connected: true }); }
  disconnect(message: string) {
    this.send = undefined;
    for (const tile of this.tiles.splice(0)) { tile.cleanup(); tile.reject(new Error(message)); }
    for (const request of this.pending.values()) { request.cleanup(); request.reject(new Error(message)); }
    this.pending.clear();
    this.notify('transport', { connected: false, error: message });
  }
  request: Rpc = <T,>(method: string, params: Record<string, unknown> = {}, timeoutMs = 10000, signal?: AbortSignal): Promise<T> => {
    if (method !== 'resources.tile') return this.perform<T>(method, params, timeoutMs, signal);
    if (!this.send) return Promise.reject(new Error('同步服务未连接'));
    if (signal?.aborted) return Promise.reject(new Error('请求已取消'));
    if (this.tiles.length >= 1024) return Promise.reject(new Error('地图请求过多，请稍后重试'));
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        const index = this.tiles.indexOf(tile);
        if (index < 0) return;
        this.tiles.splice(index, 1); tile.cleanup(); reject(new Error('请求已取消'));
      };
      const tile = { reject, cleanup: () => signal?.removeEventListener('abort', abort), run: () => {
        tile.cleanup(); ++this.activeTiles;
        void this.perform<T>(method, params, timeoutMs, signal).then(resolve, reject).finally(() => { --this.activeTiles; this.loadTiles(); });
      } };
      this.tiles.push(tile); signal?.addEventListener('abort', abort, { once: true }); this.loadTiles();
    });
  };
  private loadTiles() {
    // 六张对比图共用窗口，给镜头控制、心跳和状态保留容量。
    while (this.send && this.activeTiles < 12 && this.tiles.length) this.tiles.shift()!.run();
  }
  private perform<T>(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    if (!this.send) return Promise.reject(new Error('同步服务未连接'));
    if (signal?.aborted) return Promise.reject(new Error('请求已取消'));
    if (this.pending.size >= 64) return Promise.reject(new Error('请求过多，请稍后重试'));
    return new Promise<T>((resolve, reject) => {
      const id = this.send!(method, params);
      const finish = (message: string) => { this.pending.delete(id); cleanup(); reject(new Error(message)); };
      const abort = () => finish('请求已取消');
      const timer = setTimeout(() => finish('Windows 请求超时'), timeoutMs);
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      this.pending.set(id, { resolve: value => resolve(value as T), reject, cleanup });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }
  subscribe = (topic: string, listener: (value: unknown) => void) => {
    let group = this.listeners.get(topic);
    if (!group) { group = new Set(); this.listeners.set(topic, group); }
    group.add(listener);
    return () => { group.delete(listener); if (!group.size) this.listeners.delete(topic); };
  };
  private notify(topic: string, value: unknown) {
    for (const listener of this.listeners.get(topic) || []) listener(value);
  }
  receive(message: Record<string, unknown>) {
    if (message.type === 'event' && typeof message.topic === 'string') {
      this.notify(message.topic, message.value);
      return true;
    }
    if (message.type !== 'rpc_result') return false;
    const id = message.sourceId;
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) return true;
    const request = this.pending.get(id);
    if (!request) return true;
    this.pending.delete(id); request.cleanup();
    if (typeof message.error === 'string' && message.error) request.reject(new Error(message.error));
    else request.resolve(message.result);
    return true;
  }
}
