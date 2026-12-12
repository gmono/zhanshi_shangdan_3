import type { Page } from '@playwright/test';
type Handler = (params: Record<string, unknown>) => unknown | Promise<unknown>;
const installed = new WeakMap<Page, Map<string, Handler>>();
// 仅替换指定 RPC，其他状态、资源和心跳转发给真正的 Rust 母线。
export async function handleRpc(page: Page, method: string, handler: Handler) {
  let handlers = installed.get(page);
  if (!handlers) {
    handlers = new Map(); installed.set(page, handlers);
    await page.routeWebSocket(/ws:\/\/[^/]+:8787(?:\/|\?|$)/, client => {
      const server = client.connectToServer();
      client.onMessage(async data => {
        const value = JSON.parse(String(data));
        const handle = value.type === 'rpc' && handlers!.get(value.method);
        if (!handle) { server.send(data); return; }
        try { client.send(JSON.stringify({ type: 'rpc_result', sourceId: value.id, result: await handle(value.params || {}) })); }
        catch (error) { client.send(JSON.stringify({ type: 'rpc_result', sourceId: value.id, error: String(error) })); }
      });
    });
  }
  handlers.set(method, handler);
}
export async function rpcRoute(page: Page, method: string, handler: (route: {
  request(): { method(): string; postDataJSON(): Record<string, unknown>; postData(): string };
  fulfill(value: { json?: unknown; body?: string; status?: number; contentType?: string }): Promise<void>;
}) => unknown) {
  await handleRpc(page, method, async params => {
    let result: unknown;
    await handler({
      request: () => ({ method: () => method === 'camera.config.read' ? 'GET' : 'POST', postDataJSON: () => params, postData: () => JSON.stringify(params) }),
      fulfill: async value => { if ((value.status || 200) >= 400) throw Error(value.body || '请求失败'); result = value.json ?? JSON.parse(value.body || '{}'); },
    });
    return result;
  });
}
