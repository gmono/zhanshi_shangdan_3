import { useEffect, useRef, useState } from 'react';
import { IonButton, IonIcon } from '@ionic/react';
import { addOutline, arrowBackOutline, cameraOutline, contractOutline, locateOutline, removeOutline, scanOutline, expandOutline } from 'ionicons/icons';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { createCameraRenderer, type CameraRenderer } from './cameraRenderer';

interface Props {
  controller: boolean;
  host: string;
  onBack?: () => void;
  disabled?: boolean;
}

const labels = { near: '近焦', far: '远焦', in: '放大', out: '缩小' } as const;
interface SharedBufferEvent { getBuffer: () => ArrayBuffer; additionalData: string }
interface WebViewBridge {
  addEventListener(name: string, handler: (event: SharedBufferEvent) => void): void;
  removeEventListener(name: string, handler: (event: SharedBufferEvent) => void): void;
}
type Action = keyof typeof labels;

export function CameraPage({ controller, host, onBack, disabled = false }: Props) {
  const [status, setStatus] = useState('正在等待相机画面…');
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState('');
  const [live, setLive] = useState(false);
  const [testFrame, setTestFrame] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<CameraRenderer | null>(null);

  useEffect(() => {
    if (controller || !isTauri()) return;
    const webview = (window as unknown as { chrome?: { webview?: WebViewBridge } }).chrome?.webview;
    if (!webview) return;
    const onBuffer = (event: SharedBufferEvent) => {
      try {
        const meta = JSON.parse(event.additionalData);
        if (!canvas.current) return;
        renderer.current?.dispose();
        renderer.current = createCameraRenderer(canvas.current, event.getBuffer(), meta, source => {
          setLive(true);
          setTestFrame(source === 0);
          setStatus(source === 1 ? '相机画面' : '测试画面（等待 GB28181 摄像机）');
        });
      } catch (reason) {
        setError(`共享画面初始化失败：${reason instanceof Error ? reason.message : String(reason)}`);
      }
    };
    webview.addEventListener('sharedbufferreceived', onBuffer);
    void invoke('camera_attach').catch(reason => setError(`共享画面初始化失败：${reason instanceof Error ? reason.message : String(reason)}`));
    return () => {
      webview.removeEventListener('sharedbufferreceived', onBuffer);
      renderer.current?.dispose();
      renderer.current = null;
    };
  }, [controller]);

  const control = async (action: Action) => {
    if (!controller || !host || busy) return;
    setBusy(action);
    setError('');
    setStatus(`正在${labels[action]}…`);
    try {
      const response = await fetch(`http://${host}:1422/camera/${action === 'in' || action === 'out' ? 'zoom' : 'focus'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({} as { message?: string }));
        throw new Error(body.message || `HTTP ${response.status}`);
      }
      setStatus(`${labels[action]}已发送`);
    } catch (reason) {
      setError(`控制失败：${reason instanceof Error ? reason.message : String(reason)}`);
      setStatus('相机控制服务未连接');
    } finally {
      setBusy(null);
    }
  };

  const controls = controller ? <>
    <header className="camera-hud-top">
      <IonButton fill="clear" className="camera-hud-back" aria-label="返回主页" disabled={disabled} onClick={onBack}>
        <IonIcon slot="icon-only" icon={arrowBackOutline} />
      </IonButton>
      <div className="camera-hud-brand" aria-label="GB28181 镜头控制台">
        <span className={`camera-hud-led${host ? ' is-ready' : ''}`} />
        <span className="camera-hud-brand-copy"><small>GB / T 28181 · OPTICS</small><strong>镜头控制台</strong></span>
      </div>
      <div className={`camera-hud-link${error ? ' is-error' : host ? ' is-ready' : ''}`}><span />{error ? '异常' : host ? '平台地址已设' : '未配置大屏'}</div>
    </header>
    <section className="camera-hud-dock" role="region" aria-label="相机操作面板">
      <div className="camera-hud-heading">
        <span><i />LENS CONTROL</span>
        <b role="status" aria-live="polite">{busy ? `${labels[busy]}控制中` : status}</b>
      </div>
      <div className="camera-hud-controls">
        <div className="camera-hud-module" role="group" aria-label="相机聚焦">
          <div className="camera-hud-module-title"><IonIcon icon={locateOutline} /><span>焦点调节<small>FOCUS</small></span></div>
          <div className="camera-hud-pair">
            <button type="button" className={`camera-hud-key${busy === 'far' ? ' is-active' : ''}`} aria-label="远焦" disabled={disabled || !host || !!busy} onClick={() => void control('far')}>
              <IonIcon icon={removeOutline} /><span>远焦</span>
            </button>
            <button type="button" className={`camera-hud-key${busy === 'near' ? ' is-active' : ''}`} aria-label="近焦" disabled={disabled || !host || !!busy} onClick={() => void control('near')}>
              <IonIcon icon={addOutline} /><span>近焦</span>
            </button>
          </div>
        </div>
        <div className="camera-hud-module" role="group" aria-label="相机变倍">
          <div className="camera-hud-module-title"><IonIcon icon={scanOutline} /><span>焦距变倍<small>ZOOM</small></span></div>
          <div className="camera-hud-pair">
            <button type="button" className={`camera-hud-key${busy === 'out' ? ' is-active' : ''}`} aria-label="缩小" disabled={disabled || !host || !!busy} onClick={() => void control('out')}>
              <IonIcon icon={contractOutline} /><span>缩小</span>
            </button>
            <button type="button" className={`camera-hud-key${busy === 'in' ? ' is-active' : ''}`} aria-label="放大" disabled={disabled || !host || !!busy} onClick={() => void control('in')}>
              <IonIcon icon={expandOutline} /><span>放大</span>
            </button>
          </div>
        </div>
      </div>
      <div className="camera-hud-footer"><span>PTZ COMMAND</span><span><i />{error ? '命令未确认' : busy ? 'TRANSMITTING' : 'READY'}</span></div>
      {error && <p className="camera-hud-error" role="alert">{error}</p>}
    </section>
  </> : null;

  return <div className={`camera-page${controller ? ' camera-controller' : ' camera-display'}`} data-camera-mode={controller ? 'controller' : 'display'}>
    <div className="camera-view" aria-label="相机画面">
      <canvas ref={canvas} className="camera-canvas" width={1280} height={720} />
      {(!live || controller) && <div className="camera-waiting">
        <IonIcon icon={cameraOutline} />
        <strong>{controller ? '相机画面在大屏显示' : '相机画面'}</strong>
        <span>{status}</span>
        {!controller && !isTauri() && <small>浏览器预览不提供共享内存画面；Windows 显示端由 Rust 解码后写入 SAB。</small>}
        {error && <small className="camera-error" role="alert">{error}</small>}
      </div>}
      {!controller && live && testFrame && <div className="camera-test-badge">测试画面 · 等待 GB28181 摄像机</div>}
    </div>
    {controller && <div className="camera-controls" role="region" aria-label="相机操作面板">{controls}</div>}
  </div>;
}
