import { useEffect, useState } from 'react';
import type { PhotoPreview as Preview } from '../../photo/preview';
import { useTransport } from '../../sync/TransportContext';
import { binaryBlob } from '../../sync/binary';

// 被动显示端只读取最终合成照片，不加载图库或调用云服务。
export function PhotoPreview({ photo }: { photo?: Preview | null }) {
  const transport = useTransport();
  const rpc = transport?.rpc;
  const subscribe = transport?.subscribe;
  const [connectionVersion, setConnectionVersion] = useState(0);
  const [displayed, setDisplayed] = useState('');
  const [error, setError] = useState('');
  const resourceId = photo?.resourceId;
  useEffect(() => subscribe?.('transport', value => {
    if ((value as { connected?: boolean }).connected) setConnectionVersion(current => current + 1);
  }), [subscribe]);
  useEffect(() => {
    setError('');
    if (!resourceId || !rpc) { setDisplayed(''); return; }
    const abort = new AbortController();
    let url = '';
    void rpc<{ contentType: string; data: string }>('photo.read', { resourceId }, 20000, abort.signal).then(result => {
      if (abort.signal.aborted) return;
      url = URL.createObjectURL(binaryBlob(result)); setDisplayed(url);
    }).catch(reason => { if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { abort.abort(); if (url) URL.revokeObjectURL(url); };
  }, [resourceId, rpc, connectionVersion]);
  return <main className="photo-display" aria-label="照片预览">
    {displayed && <img src={displayed} alt="照片" draggable={false} />}
    {error && <p className="photo-display-error" role="alert">{error}</p>}
  </main>;
}
