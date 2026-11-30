import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { IonButton, IonIcon } from '@ionic/react';
import { arrowBackOutline, cameraOutline, locateOutline, scanOutline } from 'ionicons/icons';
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
type Axis = 'focus' | 'zoom';
const keyCommands = {
  ArrowLeft: { action: 'out', axis: 'zoom' },
  ArrowRight: { action: 'in', axis: 'zoom' },
  ArrowUp: { action: 'near', axis: 'focus' },
  ArrowDown: { action: 'far', axis: 'focus' },
} as const satisfies Record<string, { action: Action; axis: Axis }>;
interface DragState { pointerId: number | null; startX: number; startY: number; startSpread: { zoom: number; focus: number }; action: Action | null; axis: Axis | null; speed: number; lastSentAt: number }

export function CameraPage({ controller, host, onBack, disabled = false }: Props) {
  const [status, setStatus] = useState(controller ? '鼠标或触控拖动调节镜头' : '正在等待相机画面…');
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState('');
  const [live, setLive] = useState(false);
  const [testFrame, setTestFrame] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [spread, setSpread] = useState({ zoom: 0.5, focus: 0.5 });
  const [activeAxis, setActiveAxis] = useState<Axis | null>(null);
  const [feedback, setFeedback] = useState<{ action: Action; axis: Axis; speed: number } | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<CameraRenderer | null>(null);
  const drag = useRef<DragState>({ pointerId: null, startX: 0, startY: 0, startSpread: { zoom: 0.5, focus: 0.5 }, action: null, axis: null, speed: 0, lastSentAt: 0 });
  const commandQueue = useRef<Promise<void>>(Promise.resolve());
  const keyAction = useRef<Action | null>(null);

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

  const sendControl = (action: Action | 'stop', axis: Axis, speed = 64) => {
    if (!controller || !host) return Promise.resolve();
    const execute = async () => {
      setBusy(action === 'stop' ? null : action);
      setError('');
      if (action !== 'stop') setStatus(`正在${labels[action]}…`);
      try {
        const response = await fetch(`http://${host}:1422/camera/${axis}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, speed }),
        });
        if (!response.ok) {
          const body = await response.json().catch(() => ({} as { message?: string }));
          throw new Error(body.message || `HTTP ${response.status}`);
        }
        setStatus(action === 'stop' ? '已停止镜头调节' : `${labels[action]}已发送`);
      } catch (reason) {
        setError(`控制失败：${reason instanceof Error ? reason.message : String(reason)}`);
        setStatus('相机控制服务未连接');
      } finally {
        setBusy(null);
      }
    };
    const queued = commandQueue.current.then(execute, execute);
    commandQueue.current = queued.catch(() => undefined);
    return queued;
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current.pointerId !== event.pointerId) return;
    if (current.axis) void sendControl('stop', current.axis);
    drag.current = { pointerId: null, startX: 0, startY: 0, startSpread: spread, action: null, axis: null, speed: 0, lastSentAt: 0 };
    setDragging(false);
    setActiveAxis(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const onPadPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!host || disabled || drag.current.pointerId !== null || (event.pointerType === 'mouse' && event.button !== 0)) return;
    event.preventDefault();
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startSpread: spread,
      action: null,
      axis: null,
      speed: 0,
      lastSentAt: 0,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    setError('');
  };

  const onPadPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current.pointerId !== event.pointerId) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const dx = event.clientX - current.startX;
    const dy = event.clientY - current.startY;
    const radiusX = Math.max(1, rect.width * 0.34);
    const radiusY = Math.max(1, rect.height * 0.34);
    const deadZone = 18;
    const axis: Axis | null = Math.max(Math.abs(dx), Math.abs(dy)) < deadZone ? null : Math.abs(dx) >= Math.abs(dy) ? 'zoom' : 'focus';
    if (!axis) {
      setSpread(current.startSpread);
      setActiveAxis(null);
      setFeedback(null);
      if (current.axis) void sendControl('stop', current.axis);
      current.action = null;
      current.axis = null;
      current.speed = 0;
      return;
    }
    const action: Action = axis === 'zoom' ? dx > 0 ? 'in' : 'out' : dy < 0 ? 'near' : 'far';
    const distance = axis === 'zoom' ? Math.abs(dx) / radiusX : Math.abs(dy) / radiusY;
    const speed = Math.max(16, Math.min(255, Math.round(24 + distance * 210)));
    const change = axis === 'zoom' ? dx / radiusX : -dy / radiusY;
    setSpread({ ...current.startSpread, [axis]: Math.max(0, Math.min(1, current.startSpread[axis] + change)) });
    setActiveAxis(axis);
    const now = performance.now();
    const actionChanged = current.action !== action || current.axis !== axis;
    if (!actionChanged && (Math.abs(speed - current.speed) < 18 || now - current.lastSentAt < 90)) return;
    if (current.axis && current.axis !== axis) void sendControl('stop', current.axis);
    current.action = action;
    current.axis = axis;
    current.speed = speed;
    current.lastSentAt = now;
    setFeedback({ action, axis, speed });
    void sendControl(action, axis, speed);
  };

  const onPadKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const command = keyCommands[event.key as keyof typeof keyCommands];
    if (!command || !host || disabled) return;
    event.preventDefault();
    if (event.repeat && keyAction.current === command.action) return;
    if (keyAction.current) void sendControl('stop', keyAction.current === 'near' || keyAction.current === 'far' ? 'focus' : 'zoom');
    keyAction.current = command.action;
    setActiveAxis(command.axis);
    setFeedback({ action: command.action, axis: command.axis, speed: 128 });
    const change = command.action === 'in' || command.action === 'near' ? 0.12 : -0.12;
    setSpread(current => ({ ...current, [command.axis]: Math.max(0, Math.min(1, current[command.axis] + change)) }));
    void sendControl(command.action, command.axis, 128);
  };

  const onPadKeyUp = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const command = keyCommands[event.key as keyof typeof keyCommands];
    if (!command || keyAction.current !== command.action) return;
    event.preventDefault();
    const axis: Axis = command.axis;
    void sendControl('stop', axis);
    keyAction.current = null;
    setActiveAxis(null);
  };

  const onPadBlur = () => {
    if (keyAction.current) {
      const axis: Axis = keyAction.current === 'near' || keyAction.current === 'far' ? 'focus' : 'zoom';
      void sendControl('stop', axis);
    }
    keyAction.current = null;
    setActiveAxis(null);
  };

  return <div className={`camera-page${controller ? ' camera-controller' : ' camera-display'}`} data-camera-mode={controller ? 'controller' : 'display'}>
    {controller ? <main className="camera-remote" aria-label="摄像头遥控器">
      <header className="camera-remote-header">
        <IonButton fill="clear" className="camera-remote-back" disabled={disabled} aria-label="返回主页" onClick={onBack}>
          <IonIcon slot="start" icon={arrowBackOutline} />返回
        </IonButton>
        <h1>拍照</h1>
        <span className={`camera-remote-link${error ? ' is-error' : host ? ' is-ready' : ''}`} role="status"><i />{error ? '控制连接异常' : host ? '等待摄像头' : '未连接大屏'}</span>
      </header>
      <section className="camera-remote-console" aria-label="鼠标或触控滑动镜头控制台">
        <div className="camera-remote-axis-hints"><span><IonIcon icon={locateOutline} />上下拖动 · 焦点</span><span><IonIcon icon={scanOutline} />左右拖动 · 变倍</span></div>
        <div className={`camera-remote-pad${dragging ? ' is-dragging' : ''}${!host || disabled ? ' is-disabled' : ''}`} role="application" aria-label="镜头遥控区：左右滑动调节变倍，上下滑动调节焦点；键盘方向键也可操作" aria-disabled={!host || disabled} tabIndex={host && !disabled ? 0 : -1} data-control-action={feedback?.action ?? 'stop'} data-control-speed={feedback?.speed ?? 0}
          onPointerDown={onPadPointerDown} onPointerMove={onPadPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag} onKeyDown={onPadKeyDown} onKeyUp={onPadKeyUp} onBlur={onPadBlur}>
          <div className="camera-remote-arc camera-remote-arc-left" style={{ transform: `translateX(${-(spread.zoom - 0.5) * 40}px)` }} />
          <div className="camera-remote-arc camera-remote-arc-right" style={{ transform: `translateX(${(spread.zoom - 0.5) * 40}px)` }} />
          <span className="camera-remote-pad-label is-left">缩小</span>
          <span className="camera-remote-pad-label is-right">放大</span>
          <span className="camera-remote-pad-label is-top">近焦</span>
          <span className="camera-remote-pad-label is-bottom">远焦</span>
          <div className={`camera-remote-axis-arrow camera-remote-axis-arrow-x${activeAxis === 'zoom' ? ' is-active' : feedback?.axis === 'zoom' ? ' is-current' : ''}`} style={{ width: `${18 + spread.zoom * 42}%` }} aria-hidden="true">
            <span className="camera-remote-chevron is-left" /><span className="camera-remote-chevron is-right" />
          </div>
          <div className={`camera-remote-axis-arrow camera-remote-axis-arrow-y${activeAxis === 'focus' ? ' is-active' : feedback?.axis === 'focus' ? ' is-current' : ''}`} style={{ height: `${20 + spread.focus * 46}%` }} aria-hidden="true">
            <span className="camera-remote-chevron is-up" /><span className="camera-remote-chevron is-down" />
          </div>
        </div>
      </section>
      <footer className={`camera-remote-status${error ? ' is-error' : ''}`} role="status" aria-live="polite">
        <IonIcon icon={cameraOutline} />
        <span>{error || (dragging && feedback ? `正在${labels[feedback.action]} · 力度 ${Math.round(feedback.speed / 255 * 100)}%` : feedback ? `最后指令：${labels[feedback.action]} · 力度 ${Math.round(feedback.speed / 255 * 100)}%（非镜头位置读数）` : busy ? `正在${labels[busy]}…` : status)}</span>
      </footer>
    </main> : <div className="camera-view" aria-label="相机画面">
      <canvas ref={canvas} className="camera-canvas" width={1280} height={720} />
      {(!live || testFrame) && <div className="camera-waiting">
        <IonIcon icon={cameraOutline} />
        <strong>相机画面</strong>
        <span>{status}</span>
        {!isTauri() && <small>浏览器预览不提供共享内存画面；Windows 显示端由 Rust 解码后写入 SAB。</small>}
        {error && <small className="camera-error" role="alert">{error}</small>}
      </div>}
      {live && testFrame && <div className="camera-test-badge">测试画面 · 等待 GB28181 摄像机</div>}
    </div>}
  </div>;
}
