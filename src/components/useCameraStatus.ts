import { useEffect, useState } from 'react';

interface Status { enabled: boolean; connected: boolean; streaming: boolean; error: string; revision: number; capabilities?: { zoom: boolean; focus: boolean } }
export function useCameraStatus(host: string, active: boolean) {
  const [value, setValue] = useState<Status>();
  const [error, setError] = useState('');
  useEffect(() => {
    setValue(undefined); setError('');
    if (!host || !active) return;
    let disposed = false;
    let next: ReturnType<typeof setTimeout>;
    let pending: AbortController | undefined;
    const update = async () => {
      pending = new AbortController();
      const timeout = setTimeout(() => pending?.abort(), 4000);
      try {
        const response = await fetch(`http://${host}:1422/camera/status`, { signal: pending.signal, cache: 'no-store' });
        if (!response.ok) throw Error(`相机服务连接失败（${response.status}）`);
        const data = await response.json() as Status;
        if (typeof data.enabled !== 'boolean' || typeof data.streaming !== 'boolean' || !Number.isSafeInteger(data.revision)) throw Error('相机状态无效');
        if (!disposed) { setValue(data); setError(''); }
      } catch (reason) {
        if (!disposed) { setValue(undefined); setError(reason instanceof Error && reason.name !== 'AbortError' ? reason.message : '相机服务连接超时'); }
      } finally {
        clearTimeout(timeout);
        if (!disposed) next = setTimeout(() => void update(), 1000);
      }
    };
    void update();
    return () => { disposed = true; clearTimeout(next); pending?.abort(); };
  }, [host, active]);
  const connected = value?.streaming === true;
  const message = !host ? '未连接大屏' : error || value?.error || (value ? !value.enabled ? '摄像头未配置' : connected ? '已连接' : '等待摄像头' : '连接中…');
  return { value, connected, message, failed: Boolean(error || value?.error) };
}
