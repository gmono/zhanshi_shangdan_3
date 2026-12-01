import { useEffect, useState } from 'react';
import { photoPreviewUrl, type PhotoPreview as Preview } from '../../photo/preview';

// 被动显示端：不导入图片库、抠图 API、合成器或打印模块。
export function PhotoPreview({ host, photo }: { host: string; photo?: Preview | null }) {
  const [displayed, setDisplayed] = useState('');
  const [error, setError] = useState(false);
  const url = photo ? photoPreviewUrl(host, photo) : '';
  useEffect(() => {
    let active = true;
    if (!url) { setDisplayed(''); setError(false); return; }
    const image = new Image();
    image.onload = () => { if (active) { setDisplayed(url); setError(false); } };
    image.onerror = () => { if (active) setError(true); };
    image.src = url;
    return () => { active = false; image.onload = null; image.onerror = null; };
  }, [url]);
  return <main className="photo-display" aria-label="照片预览">
    {displayed && <img src={displayed} alt="照片" draggable={false} />}
    {error && <p className="photo-display-error" role="alert">照片预览暂不可用</p>}
  </main>;
}
