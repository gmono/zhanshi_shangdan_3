import { useEffect, useState } from 'react';
import { parseCatalog, type ResourceCatalog } from './resourceCatalog';
import { parseProgress, type ResourceProgress } from './resourceProgress';
import { useTransport } from '../sync/TransportContext';

export function useResourceCatalog(host: string, enabled: boolean, retain: boolean) {
  const transport = useTransport();
  const rpc = transport?.rpc, subscribe = transport?.subscribe;
  const [loaded, setLoaded] = useState<{ host: string; catalog: ResourceCatalog } | null>(null);
  const [message, setMessage] = useState('');
  const [progress, setProgress] = useState<ResourceProgress | null>(null);
  useEffect(() => {
    if (!enabled || !host || !rpc || !subscribe) return;
    let stopped = false;
    let received = false;
    let retry: ReturnType<typeof setTimeout>;
    const abort = new AbortController();
    const target = `${host}:8787`;
    setProgress(null); setMessage('正在读取地图状态…');
    const fail = (reason: string) => {
      if (stopped) return;
      setProgress(previous => ({ phase: 'error', completed: previous?.completed || 0, total: previous?.total || 0, elapsedMs: previous?.elapsedMs || 0, message: '地图状态读取失败', error: `Windows ${target}：${reason}` }));
      setMessage('地图状态读取失败');
      clearTimeout(retry); retry = setTimeout(readSnapshot, 1000);
    };
    const accept = (value: unknown) => {
      if (stopped) return;
      const payload = value as { progress?: unknown; catalog?: unknown } | null;
      const reported = parseProgress(payload?.progress);
      const catalog = parseCatalog(payload?.catalog);
      if (!reported) { fail('地图进度消息格式无效'); return; }
      if (reported.phase === 'ready' && !catalog) { fail('地图资源目录缺失或格式无效'); return; }
      received = true; clearTimeout(retry);
      setProgress(reported); setMessage(catalog ? '' : reported.message);
      if (catalog) setLoaded({ host, catalog });
    };
    async function readSnapshot() {
      received = false;
      try { const snapshot = await rpc!('resources.snapshot', {}, 10000, abort.signal); if (!received) accept(snapshot); }
      catch (reason) { if (!received && !abort.signal.aborted) fail(reason instanceof Error ? reason.message : String(reason)); }
    }
    const unsubscribe = subscribe('resources', accept);
    const unsubscribeTransport = subscribe('transport', value => {
      const connection = value as { connected?: boolean; error?: string };
      if (connection.connected) void readSnapshot();
      else fail(connection.error || '同步连接已中断，正在重连');
    });
    void readSnapshot();
    return () => { stopped = true; abort.abort(); clearTimeout(retry); unsubscribe(); unsubscribeTransport(); };
  }, [host, enabled, rpc, subscribe]);
  return { catalog: loaded && loaded.host === host && (enabled || retain) ? loaded.catalog : null, message, progress };
}
