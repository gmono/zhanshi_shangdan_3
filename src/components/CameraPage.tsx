import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { IonButton, IonIcon } from '@ionic/react';
import { arrowBackOutline, cameraOutline } from 'ionicons/icons';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { createCameraRenderer, type CameraBufferMeta, type CameraRenderer } from './cameraRenderer';
import { useCameraStatus } from './useCameraStatus';

interface Props {
  controller: boolean;
  rpc: Rpc;
  onBack?: () => void;
  disabled?: boolean;
  capturing?: boolean;
  onCapture?: () => Promise<void>;
}
type Rpc = <T>(method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<T>;

// WebView2 parses the JSON passed to PostSharedBufferToScript before dispatch.
interface SharedBufferEvent { getBuffer: () => ArrayBuffer; additionalData: unknown }
interface WebViewBridge {
  addEventListener(name: string, handler: (event: SharedBufferEvent) => void): void;
  removeEventListener(name: string, handler: (event: SharedBufferEvent) => void): void;
}
function readBufferMeta(value: unknown, byteLength: number): CameraBufferMeta {
  if (!value || typeof value !== 'object') throw new Error('视频参数无效');
  const { width, height, headerBytes, slotBytes } = value as Partial<CameraBufferMeta>;
  if (typeof width !== 'number' || typeof height !== 'number' || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || width % 2 || height % 2) throw new Error('画面尺寸无效');
  const frameBytes = width * height * 3 / 2;
  if (!Number.isSafeInteger(frameBytes) || headerBytes !== 64 || slotBytes !== frameBytes) throw new Error('视频参数无效');
  if (byteLength < headerBytes + 2 * slotBytes) throw new Error('视频缓冲区长度不足');
  return { width, height, headerBytes, slotBytes };
}
type Action = 'near' | 'far' | 'in' | 'out';
type Axis = 'focus' | 'zoom';
const keyCommands = {
  ArrowLeft: { action: 'out', axis: 'zoom' },
  ArrowRight: { action: 'in', axis: 'zoom' },
  ArrowUp: { action: 'near', axis: 'focus' },
  ArrowDown: { action: 'far', axis: 'focus' },
} as const satisfies Record<string, { action: Action; axis: Axis }>;
interface DragState { pointerId: number | null; startX: number; startY: number; startSpread: { zoom: number; focus: number }; action: Action | null; axis: Axis | null; speed: number; lastSentAt: number }
interface ControlIntent { action: Action | 'stop'; axis: Axis; speed: number; epoch: number }

export function CameraPage({ controller, rpc, onBack, disabled = false, capturing = false, onCapture }: Props) {
  const cameraStatus = useCameraStatus(!disabled, rpc);
  const [error, setError] = useState('');
  const [live, setLive] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [spread, setSpread] = useState({ zoom: 0.5, focus: 0.5 });
  const [activeAxis, setActiveAxis] = useState<Axis | null>(null);
  const [feedback, setFeedback] = useState<{ action: Action; axis: Axis; speed: number } | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<CameraRenderer | null>(null);
  const drag = useRef<DragState>({ pointerId: null, startX: 0, startY: 0, startSpread: { zoom: 0.5, focus: 0.5 }, action: null, axis: null, speed: 0, lastSentAt: 0 });
  const controlQueue = useRef<{ running: boolean; pending: ControlIntent[] }>({ running: false, pending: [] });
  const keyAction = useRef<Action | null>(null);
  const activeControls = useRef(new Set<Axis>());
  const controlEpoch = useRef(0);
  const [bufferRevision, setBufferRevision] = useState(-1);

  const sendControl = useCallback((action: Action | 'stop', axis: Axis, speed = 64) => {
    if (!controller) return;
    if (action !== 'stop') activeControls.current.add(axis);
    else activeControls.current.delete(axis);
    setError('');
    const queue = controlQueue.current;
    const intent = { action, axis, speed, epoch: controlEpoch.current };
    if (action === 'stop') {
      queue.pending = queue.pending.filter(pending => pending.axis !== axis);
      queue.pending.push(intent);
    } else {
      const last = queue.pending.at(-1);
      if (last && last.axis === axis && last.action !== 'stop') queue.pending[queue.pending.length - 1] = intent;
      else queue.pending.push(intent);
    }
    if (queue.running) return;
    queue.running = true;
    void (async () => {
      while (queue.pending.length) {
        const intent = queue.pending.shift()!;
        if (intent.epoch !== controlEpoch.current && intent.action !== 'stop') continue;
        try {
          await rpc('camera.control', { axis: intent.axis, action: intent.action, speed: intent.speed }, 8000);
        } catch (reason) {
          queue.pending = queue.pending.filter(pending => pending.action === 'stop');
          activeControls.current.clear();
          keyAction.current = null;
          drag.current.action = null;
          drag.current.axis = null;
          setError(`控制失败：${reason instanceof Error ? reason.message : String(reason)}`);
        }
      }
      queue.running = false;
    })();
  }, [controller, rpc]);

  useEffect(() => {
    if (!controller && cameraStatus.value && cameraStatus.value.revision !== bufferRevision) setBufferRevision(cameraStatus.value.revision);
  }, [controller, cameraStatus.value, bufferRevision]);

  useEffect(() => {
    const stop = () => {
      ++controlEpoch.current;
      keyAction.current = null;
      drag.current.pointerId = null;
      drag.current.action = null;
      drag.current.axis = null;
      setDragging(false);
      setActiveAxis(null);
      for (const axis of activeControls.current) sendControl('stop', axis);
    };
    if (disabled) stop();
    window.addEventListener('blur', stop);
    document.addEventListener('visibilitychange', stop);
    return () => { stop(); window.removeEventListener('blur', stop); document.removeEventListener('visibilitychange', stop); };
  }, [disabled, sendControl]);

  useEffect(() => {
    if (!controller || disabled) return;
    const refresh = setInterval(() => {
      const current = drag.current;
      if (current.pointerId !== null && current.axis && current.action) sendControl(current.action, current.axis, current.speed);
      else if (keyAction.current) sendControl(keyAction.current, keyAction.current === 'near' || keyAction.current === 'far' ? 'focus' : 'zoom', 128);
    }, 700);
    return () => clearInterval(refresh);
  }, [controller, disabled, sendControl]);

  useEffect(() => {
    if (controller || !isTauri() || bufferRevision < 0) return;
    const webview = (window as unknown as { chrome?: { webview?: WebViewBridge } }).chrome?.webview;
    if (!webview) return;
    let disposed = false;
    const onBuffer = (event: SharedBufferEvent) => {
      try {
        const buffer = event.getBuffer();
        const meta = readBufferMeta(event.additionalData, buffer.byteLength);
        if (!canvas.current) return;
        renderer.current?.dispose();
        renderer.current = null;
        setLive(false);
        renderer.current = createCameraRenderer(canvas.current, buffer, meta, source => {
          setLive(source === 1);
        });
        setError('');
      } catch (reason) {
        setLive(false);
        setError(`摄像头预览初始化失败：${reason instanceof Error ? reason.message : String(reason)}`);
      }
    };
    webview.addEventListener('sharedbufferreceived', onBuffer);
    void invoke('camera_attach').catch(reason => { if (!disposed) setError(`摄像头预览初始化失败：${reason instanceof Error ? reason.message : String(reason)}`); });
    return () => {
      disposed = true;
      webview.removeEventListener('sharedbufferreceived', onBuffer);
      renderer.current?.dispose();
      renderer.current = null;
    };
  }, [controller, bufferRevision]);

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
    if (disabled || drag.current.pointerId !== null || (event.pointerType === 'mouse' && event.button !== 0)) return;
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
    if (!command || disabled) return;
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
    if (drag.current.axis) sendControl('stop', drag.current.axis);
    drag.current.pointerId = null;
    drag.current.action = null;
    drag.current.axis = null;
    setDragging(false);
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
        <span className={`camera-remote-link${error || cameraStatus.failed ? ' is-error' : cameraStatus.connected ? ' is-ready' : ''}`} role="status"><i />{error ? '控制连接异常' : cameraStatus.message}</span>
      </header>
      <section className="camera-remote-console" aria-label="鼠标或触控滑动镜头控制台">
        <div className={`camera-remote-pad${dragging ? ' is-dragging' : ''}${disabled ? ' is-disabled' : ''}`} role="application" aria-label="镜头遥控区：左右滑动调节变倍，上下滑动调节焦点；键盘方向键也可操作" aria-disabled={disabled} tabIndex={!disabled ? 0 : -1} data-control-action={feedback?.action ?? 'stop'} data-control-speed={feedback?.speed ?? 0}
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
      <div className="camera-shutter-row"><button type="button" className={`camera-shutter${capturing ? ' is-busy' : ''}`} aria-label="拍照" disabled={disabled || capturing || !onCapture} onClick={() => { setError(''); void onCapture?.().catch(reason => setError(reason instanceof Error ? reason.message : String(reason))); }}><span /></button></div>
      {error && <p className="camera-remote-status is-error" role="alert">{error}</p>}
    </main> : <div className="camera-view" aria-label="相机画面">
      <canvas ref={canvas} className="camera-canvas" width={1280} height={720} />
      {(!live || !cameraStatus.connected) && <div className="camera-waiting">
        <IonIcon icon={cameraOutline} />
        <strong>相机画面</strong>
        <span>{cameraStatus.message}</span>
        {error && <small className="camera-error" role="alert">{error}</small>}
      </div>}
    </div>}
  </div>;
}
