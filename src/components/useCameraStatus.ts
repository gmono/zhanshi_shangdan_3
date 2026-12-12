import { useEffect, useState } from 'react';

interface Status { enabled: boolean; connected: boolean; streaming: boolean; error: string; revision: number; capabilities?: { zoom: boolean; focus: boolean } }
type Rpc = <T>(method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<T>;
export function useCameraStatus(active: boolean, rpc: Rpc) {
  const [value, setValue] = useState<Status>();
  const [error, setError] = useState('');
  useEffect(() => {
    setValue(undefined); setError('');
    if (!active) return;
    let disposed = false;
    let next: ReturnType<typeof setTimeout>;
    const update = async () => {
      try {
        const data = await rpc<Status>('camera.status', {}, 5000);
        if (typeof data.enabled !== 'boolean' || typeof data.streaming !== 'boolean' || !Number.isSafeInteger(data.revision)) throw Error('相机状态无效');
        if (!disposed) { setValue(data); setError(''); }
      } catch (reason) {
        if (!disposed) { setValue(undefined); setError(reason instanceof Error ? reason.message : String(reason)); }
      } finally {
        if (!disposed) next = setTimeout(() => void update(), 1000);
      }
    };
    void update();
    return () => { disposed = true; clearTimeout(next); };
  }, [active, rpc]);
  const connected = value?.streaming === true;
  const message = error || value?.error || (value ? !value.enabled ? '摄像头未配置' : connected ? '已连接' : '等待摄像头' : '连接中…');
  return { value, connected, message, failed: Boolean(error || value?.error) };
}
