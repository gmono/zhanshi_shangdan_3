import { useCallback, useEffect, useRef, useState } from 'react';
import { IonButton, IonButtons, IonContent, IonHeader, IonIcon, IonInput, IonItem, IonLabel, IonList, IonModal, IonTitle, IonToolbar, useIonViewWillEnter, useIonViewWillLeave } from '@ionic/react';
import { videocamOutline } from 'ionicons/icons';
import { isIPv4 } from '../../sync/useSync';
import { cameraRequest, cameraValidation, emptyCamera, normalizeCamera, type CameraConnection, type CameraGrant, type DiscoveredCamera, type SavedCamera } from './cameraConfig';

type Phase = 'loading' | 'ready' | 'testing' | 'passed' | 'saving' | 'saved' | 'error';
interface Grant { token: string; fingerprint: string; expires: number }
const messageOf = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);

export function CameraSettings({ host }: { host: string }) {
  const [draft, setDraft] = useState<CameraConnection>(emptyCamera);
  const [saved, setSaved] = useState<SavedCamera>();
  const [phase, setPhase] = useState<Phase>('loading');
  const [message, setMessage] = useState('正在读取已保存的摄像头配置…');
  const [grant, setGrant] = useState<Grant>();
  const [discovering, setDiscovering] = useState(false);
  const [searching, setSearching] = useState(false);
  const [devices, setDevices] = useState<DiscoveredCamera[]>([]);
  const [discoveryMessage, setDiscoveryMessage] = useState('');
  const epoch = useRef(0);
  const request = useRef<AbortController | undefined>(undefined);
  const discoveryRequest = useRef<AbortController | undefined>(undefined);
  const current = useRef(draft);
  const context = useRef(host);
  context.current = host;
  const fingerprint = JSON.stringify([host, saved?.revision, normalizeCamera(draft)]);
  const latestFingerprint = useRef(fingerprint);
  latestFingerprint.current = fingerprint;
  const invalidate = useCallback(() => {
    ++epoch.current;
    request.current?.abort();
    setGrant(undefined);
  }, []);

  const load = useCallback(async () => {
    invalidate();
    const id = epoch.current;
    const abort = new AbortController(); request.current = abort;
    setSaved(undefined); setDraft(emptyCamera); current.current = emptyCamera;
    setPhase('loading'); setMessage('正在读取已保存的摄像头配置…');
    if (!isIPv4(host)) { setPhase('error'); setMessage('请先填写并保存 Windows 地址，再配置摄像头。'); return; }
    try {
      const value = await cameraRequest<SavedCamera>(host, 'config', { signal: abort.signal });
      if (epoch.current !== id || context.current !== host) return;
      if (!value.config || typeof value.config.address !== 'string' || !Number.isSafeInteger(value.revision) || !value.platform) throw new Error('相机服务配置响应无效，请检查两端版本');
      // 服务端不会回传密码；不将 SIP 密码写入 localStorage。
      value.config.password = '';
      setSaved(value); setDraft(value.config); current.current = value.config;
      setPhase('ready'); setMessage(value.enabled ? '当前显示的是已保存配置；修改后须重新测试并点击保存。' : '尚未保存摄像头；填写并测试成功后，点击保存才会启用。');
    } catch (reason) {
      if (epoch.current !== id) return;
      setPhase('error'); setMessage(messageOf(reason));
    }
  }, [host, invalidate]);
  const dispose = useCallback(() => { invalidate(); discoveryRequest.current?.abort(); }, [invalidate]);
  useEffect(() => {
    void load();
    return dispose;
  }, [load, dispose]);
  useIonViewWillEnter(() => { void load(); }, [load]);
  useIonViewWillLeave(() => {
    invalidate(); discoveryRequest.current?.abort(); setDiscovering(false);
  }, [invalidate]);
  useEffect(() => {
    if (!grant) return;
    const timer = setTimeout(() => {
      setGrant(undefined); setPhase('ready'); setMessage('连接测试已过期，请重新测试后再保存。');
    }, Math.max(0, grant.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [grant]);

  const change = (next: CameraConnection) => {
    invalidate(); current.current = next; setDraft(next);
    setPhase('ready'); setMessage('草稿尚未保存；修改后必须重新测试连接。');
  };
  const test = async () => {
    invalidate();
    const validation = cameraValidation(current.current, saved);
    if (validation) { setPhase('error'); setMessage(validation); return; }
    if (!saved) { setPhase('error'); setMessage('请先重新加载 Windows 相机配置。'); return; }
    const id = epoch.current, tested = latestFingerprint.current;
    const abort = new AbortController(); request.current = abort;
    setPhase('testing'); setMessage('正在校验 GB28181 注册认证和在线通道目录…');
    try {
      const result = await cameraRequest<CameraGrant>(host, 'test-connection', { body: { config: normalizeCamera(current.current), revision: saved.revision }, signal: abort.signal });
      if (epoch.current !== id || latestFingerprint.current !== tested) return;
      if (!result.testToken || !Number.isFinite(result.expiresInMs) || result.expiresInMs <= 0) throw new Error('相机服务未返回有效测试凭据，不能保存');
      setGrant({ token: result.testToken, fingerprint: tested, expires: Date.now() + result.expiresInMs });
      setPhase('passed'); setMessage('测试通过，尚未生效。请点击“保存摄像头配置”。');
    } catch (reason) {
      if (epoch.current !== id) return;
      setPhase('error'); setMessage(messageOf(reason));
    }
  };
  const save = async () => {
    if (!grant || grant.fingerprint !== latestFingerprint.current || grant.expires <= Date.now()) {
      invalidate(); setPhase('error'); setMessage('请先测试当前填写的配置，通过后再点击保存。'); return;
    }
    const id = epoch.current;
    const abort = new AbortController(); request.current = abort;
    setPhase('saving'); setMessage('正在保存到 Windows…');
    try {
      await cameraRequest(host, 'config', { body: { config: normalizeCamera(current.current), testToken: grant.token }, signal: abort.signal });
      if (epoch.current !== id) return;
      await load();
      setPhase('saved'); setMessage('摄像头配置已保存并启用。');
    } catch (reason) {
      if (epoch.current !== id) return;
      setGrant(undefined); setPhase('error'); setMessage(`${messageOf(reason)}；如网络中断，请重新加载确认保存结果。`);
    }
  };
  const discover = async () => {
    discoveryRequest.current?.abort();
    const abort = new AbortController(); discoveryRequest.current = abort;
    setDiscovering(true); setSearching(true); setDevices([]); setDiscoveryMessage('');
    try {
      const result = await cameraRequest<{ devices: DiscoveredCamera[]; message: string }>(host, 'devices', { signal: abort.signal });
      if (abort.signal.aborted) return;
      if (!Array.isArray(result.devices)) throw new Error('摄像头目录响应无效');
      setDevices(result.devices); setDiscoveryMessage(result.message);
    } catch (reason) { if (!abort.signal.aborted) setDiscoveryMessage(messageOf(reason)); }
    finally { if (!abort.signal.aborted) setSearching(false); }
  };
  const locked = phase === 'loading' || phase === 'saving';
  const input = (label: string, key: 'address' | 'deviceId' | 'channelId' | 'password', placeholder: string) => <IonItem><IonInput label={label} labelPlacement="stacked" value={draft[key]} type={key === 'password' ? 'password' : 'text'} inputmode={key === 'password' ? 'text' : key === 'address' ? 'decimal' : 'numeric'} autocapitalize="off" autocorrect="off" autocomplete="off" placeholder={placeholder} disabled={locked} onIonInput={event => change({ ...current.current, [key]: event.detail.value || '' })} /></IonItem>;

  return <section className="camera-settings-section" aria-label="摄像头设置">
    <h2>GB/T 28181 摄像头</h2>
    <p className="camera-settings-hint">可选择向本平台注册的设备，也可手动填写。搜索、填写和测试均不切换当前摄像头，只有点击保存才生效。</p>
    {saved && <p className="camera-settings-hint">摄像头端须启用 GB28181：平台地址为 {host}，SIP 端口 {saved.platform.sipPort}，平台 ID {saved.platform.id}，域 {saved.platform.domain}。</p>}
    <div className="camera-settings-form">
      <IonList inset className="settings-list camera-settings">
        <IonItem><IonIcon slot="start" icon={videocamOutline} /><IonLabel><h2>摄像头连接</h2><p>搜索仅列出已向本平台注册的设备，不是扫描任意局域网摄像头。</p></IonLabel><IonButton type="button" slot="end" fill="outline" disabled={!saved || locked} onClick={() => void discover()}>搜索摄像头</IonButton></IonItem>
        {input('摄像头地址', 'address', '192.168.1.50')}
        <IonItem><IonInput label="SIP 端口" labelPlacement="stacked" type="number" inputmode="numeric" value={draft.sipPort || ''} disabled={locked} onIonInput={event => change({ ...current.current, sipPort: Number(event.detail.value || 0) })} /></IonItem>
        {input('设备 ID', 'deviceId', '20 位数字')}
        {input('通道 ID', 'channelId', '20 位数字')}
        {input('GB28181 密码', 'password', saved?.hasPassword ? '同一摄像头留空保留已保存密码' : '摄像头 SIP 密码')}
      </IonList>
      <p className={`camera-connection-message ${phase === 'passed' || phase === 'saved' ? 'is-success' : phase === 'error' ? 'is-error' : ''}`} role="status" aria-live="polite">{message}</p>
      <div className="camera-settings-actions">
        <IonButton type="button" fill="outline" disabled={!saved || locked || phase === 'testing'} onClick={() => void test()}>{phase === 'testing' ? '测试中…' : '测试连接'}</IonButton>
        <IonButton type="button" className="save-camera" disabled={phase !== 'passed' || !grant || grant.fingerprint !== fingerprint} onClick={() => void save()}>{phase === 'saving' ? '保存中…' : '保存摄像头配置'}</IonButton>
      </div>
      <IonButton type="button" fill="clear" disabled={phase === 'saving'} onClick={() => void load()}>重新加载已保存配置</IonButton>
    </div>
    <IonModal isOpen={discovering} onDidDismiss={() => { discoveryRequest.current?.abort(); setDiscovering(false); }}>
      <IonHeader><IonToolbar><IonTitle>已注册摄像头</IonTitle><IonButtons slot="end"><IonButton onClick={() => setDiscovering(false)}>关闭</IonButton></IonButtons></IonToolbar></IonHeader>
      <IonContent><IonList inset>{devices.length ? devices.map(device => <IonItem button key={`${device.address}:${device.sipPort}:${device.channelId}`} onClick={() => {
        change({ ...current.current, address: device.address, sipPort: device.sipPort, deviceId: device.deviceId, channelId: device.channelId, password: '' }); setDiscovering(false);
      }}><IonLabel><h2>{device.address}:{device.sipPort}</h2><p>{device.channelId} · 选择后仍须测试并保存</p></IonLabel></IonItem>) : <IonItem><IonLabel className="ion-text-wrap">{searching ? '正在查询已注册设备目录…' : discoveryMessage || '没有发现已注册设备，请手动填写摄像头地址。'}</IonLabel></IonItem>}</IonList></IonContent>
    </IonModal>
  </section>;
}
