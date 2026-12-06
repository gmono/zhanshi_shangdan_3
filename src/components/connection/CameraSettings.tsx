import { useCallback, useEffect, useRef, useState } from 'react';
import { IonButton, IonButtons, IonContent, IonHeader, IonIcon, IonInput, IonItem, IonLabel, IonList, IonModal, IonSelect, IonSelectOption, IonTitle, IonToggle, IonToolbar, useIonViewWillEnter, useIonViewWillLeave } from '@ionic/react';
import { refreshOutline, videocamOutline } from 'ionicons/icons';
import { isIPv4 } from '../../sync/useSync';
import { cameraRequest, cameraValidation, emptyCamera, normalizeCamera, type CameraConnection, type CameraGrant, type DiscoveredCamera, type SavedCamera } from './cameraConfig';

type Phase = 'loading' | 'ready' | 'testing' | 'passed' | 'saving' | 'saved' | 'error';
interface Grant { token: string; fingerprint: string; expires: number }
const messageOf = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);

export function CameraSettings({ host }: { host: string }) {
  const [draft, setDraft] = useState<CameraConnection>(emptyCamera);
  const [saved, setSaved] = useState<SavedCamera>();
  const [phase, setPhase] = useState<Phase>('loading');
  const [message, setMessage] = useState('');
  const [profiles, setProfiles] = useState<Array<{ token: string; name: string }>>([]);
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
    setProfiles([]); setPhase('loading'); setMessage('读取中…');
    if (!isIPv4(host)) { setPhase('error'); setMessage('请先连接 Windows 大屏'); return false; }
    try {
      const value = await cameraRequest<SavedCamera>(host, 'config', { signal: abort.signal });
      if (epoch.current !== id || context.current !== host) return;
      if (!value.config || typeof value.config.address !== 'string' || !Number.isSafeInteger(value.revision) || !value.platform) throw new Error('相机服务配置响应无效，请检查两端版本');
      // 服务端不会回传密码；不将 SIP 密码写入 localStorage。
      value.config = { ...emptyCamera, ...value.config, protocol: value.enabled ? value.config.protocol || 'gb28181' : 'onvif', password: '' };
      setSaved(value); setDraft(value.config); current.current = value.config;
      setPhase('ready'); setMessage(''); return true;
    } catch (reason) {
      if (epoch.current !== id) return;
      setPhase('error'); setMessage(messageOf(reason)); return false;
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
      setGrant(undefined); setPhase('ready'); setMessage('连接测试已过期');
    }, Math.max(0, grant.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [grant]);

  const change = (next: CameraConnection) => {
    invalidate(); current.current = next; setDraft(next);
    setPhase('ready'); setMessage('');
  };
  const test = async () => {
    invalidate();
    const validation = cameraValidation(current.current, saved);
    if (validation) { setPhase('error'); setMessage(validation); return; }
    if (!saved) { setPhase('error'); setMessage('请先重新加载 Windows 相机配置。'); return; }
    const id = epoch.current, tested = latestFingerprint.current;
    const abort = new AbortController(); request.current = abort;
    setPhase('testing'); setMessage('连接中…');
    try {
      const result = await cameraRequest<CameraGrant>(host, 'test-connection', { body: { config: normalizeCamera(current.current), revision: saved.revision }, signal: abort.signal });
      if (epoch.current !== id || latestFingerprint.current !== tested) return;
      if (!result.testToken || !Number.isFinite(result.expiresInMs) || result.expiresInMs <= 0) throw new Error('相机服务未返回有效测试凭据，不能保存');
      setGrant({ token: result.testToken, fingerprint: tested, expires: Date.now() + result.expiresInMs });
      setProfiles(result.profiles || []); setPhase('passed'); setMessage('连接成功');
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
      if (await load()) { setPhase('saved'); setMessage('已保存'); }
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
  const input = (label: string, key: 'address' | 'deviceId' | 'channelId' | 'password' | 'username' | 'servicePath', placeholder?: string) => <IonItem><IonInput label={label} labelPlacement="stacked" value={draft[key]} type={key === 'password' ? 'password' : 'text'} inputmode={key === 'address' ? 'decimal' : key === 'deviceId' || key === 'channelId' ? 'numeric' : 'text'} autocapitalize="off" autocorrect="off" autocomplete="off" placeholder={placeholder} disabled={locked} onIonInput={event => change({ ...current.current, [key]: event.detail.value || '' })} /></IonItem>;

  return <section className="camera-settings-section" aria-label="摄像头设置">
    <div className="camera-settings-form">
      <IonList inset className="settings-list camera-settings">
        <IonItem><IonIcon slot="start" icon={videocamOutline} /><IonLabel>摄像头</IonLabel><IonButton type="button" slot="end" fill="outline" disabled={!saved || locked} onClick={() => void discover()}>搜索摄像头</IonButton><IonButton type="button" slot="end" fill="clear" aria-label="重新加载配置" disabled={locked} onClick={() => void load()}><IonIcon slot="icon-only" icon={refreshOutline} /></IonButton></IonItem>
        <IonItem><IonSelect label="接入方式" value={draft.protocol} disabled={locked} interface="popover" onIonChange={event => { if (event.detail.value === 'onvif' || event.detail.value === 'gb28181') { setProfiles([]); change({ ...current.current, protocol: event.detail.value, password: '', profileToken: '' }); } }}><IonSelectOption value="onvif">ONVIF</IonSelectOption><IonSelectOption value="gb28181">GB28181</IonSelectOption></IonSelect></IonItem>
        <div className="camera-field-grid">
          {input('摄像头地址', 'address', '192.168.1.50')}
          <IonItem><IonInput label={draft.protocol === 'onvif' ? '服务端口' : 'SIP 端口'} labelPlacement="stacked" type="number" inputmode="numeric" value={(draft.protocol === 'onvif' ? draft.onvifPort : draft.sipPort) || ''} disabled={locked} onIonInput={event => change({ ...current.current, [draft.protocol === 'onvif' ? 'onvifPort' : 'sipPort']: Number(event.detail.value || 0) })} /></IonItem>
          {draft.protocol === 'onvif' ? <>{input('用户名', 'username')}{input('密码', 'password', saved?.hasPassword ? '已保存，留空保留' : undefined)}{input('服务路径', 'servicePath')}<IonItem><IonToggle checked={draft.onvifTls} disabled={locked} onIonChange={event => change({ ...current.current, onvifTls: event.detail.checked })}>HTTPS</IonToggle></IonItem>
            <IonItem><IonSelect label="视频通道" labelPlacement="stacked" value={draft.profileToken} disabled={locked} interface="popover" onIonChange={event => change({ ...current.current, profileToken: String(event.detail.value || '') })}><IonSelectOption value="">默认通道</IonSelectOption>{draft.profileToken && !profiles.some(profile => profile.token === draft.profileToken) && <IonSelectOption value={draft.profileToken}>{draft.profileToken}</IonSelectOption>}{profiles.map(profile => <IonSelectOption key={profile.token} value={profile.token}>{profile.name || profile.token}</IonSelectOption>)}</IonSelect></IonItem>
          </> : <>{input('设备 ID', 'deviceId', '20 位数字')}{input('通道 ID', 'channelId', '20 位数字')}{input('GB28181 密码', 'password', saved?.hasPassword ? '已保存，留空保留' : undefined)}</>}
        </div>
      </IonList>
      {message && <p className={`camera-connection-message ${phase === 'passed' || phase === 'saved' ? 'is-success' : phase === 'error' ? 'is-error' : ''}`} role={phase === 'error' ? 'alert' : 'status'} aria-live="polite">{message}</p>}
      <div className="camera-settings-actions">
        <IonButton type="button" fill="outline" disabled={!saved || locked || phase === 'testing'} onClick={() => void test()}>{phase === 'testing' ? '测试中…' : '测试连接'}</IonButton>
        <IonButton type="button" className="save-camera" disabled={phase !== 'passed' || !grant || grant.fingerprint !== fingerprint} onClick={() => void save()}>{phase === 'saving' ? '保存中…' : '保存摄像头配置'}</IonButton>
      </div>
    </div>
    <IonModal isOpen={discovering} onDidDismiss={() => { discoveryRequest.current?.abort(); setDiscovering(false); }}>
      <IonHeader><IonToolbar><IonTitle>搜索摄像头</IonTitle><IonButtons slot="end"><IonButton disabled={searching} onClick={() => void discover()}>重新搜索</IonButton><IonButton onClick={() => setDiscovering(false)}>关闭</IonButton></IonButtons></IonToolbar></IonHeader>
      <IonContent><IonList inset>{devices.length ? devices.map(device => <IonItem button key={`${device.protocol}:${device.address}:${device.onvifPort || device.sipPort}:${device.servicePath || device.channelId}`} onClick={() => {
        setProfiles([]); change({ ...emptyCamera, address: device.address, protocol: device.protocol, onvifPort: device.onvifPort || 80, onvifTls: device.onvifTls || false, servicePath: device.servicePath || emptyCamera.servicePath, sipPort: device.sipPort || 5060, deviceId: device.deviceId || '', channelId: device.channelId || '' }); setDiscovering(false);
      }}><IonLabel><h2>{device.name || device.address}</h2><p>{device.address}:{device.protocol === 'onvif' ? device.onvifPort : device.sipPort} · {device.protocol === 'onvif' ? 'ONVIF' : device.channelId}</p></IonLabel></IonItem>) : <IonItem><IonLabel className="ion-text-wrap">{searching ? '搜索中…' : discoveryMessage || '未找到摄像头'}</IonLabel></IonItem>}</IonList></IonContent>
    </IonModal>
  </section>;
}
