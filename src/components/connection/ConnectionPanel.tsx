import { useEffect, useRef, useState, type FormEvent } from 'react';
import { IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonIcon, IonInput, IonItem, IonLabel, IonList, IonModal, IonPage, IonSegment, IonSegmentButton, IonTitle, IonToolbar, useIonViewWillLeave } from '@ionic/react';
import { radioOutline } from 'ionicons/icons';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { CameraSettings } from './CameraSettings';
import type { Rpc } from './cameraConfig';
import { BaiduCloudSettings } from './BaiduCloudSettings';
import { PrinterSettings } from './PrinterSettings';
import type { Connection, DiscoveredDisplay } from '../../sync/useSync';

interface Props {
  value: Connection;
  onSave: (value: Connection) => void;
  status: string;
  displays: number;
  error: string;
  homePath: string;
  rpc: Rpc;
}

export function ConnectionPanel({ value, onSave, status, displays, error, homePath, rpc }: Props) {
  const [tab, setTab] = useState<'connection' | 'camera' | 'baidu' | 'printer'>('connection');
  const [ip, setIp] = useState(value.ip);
  const [discovering, setDiscovering] = useState(false);
  const [searching, setSearching] = useState(false);
  const [devices, setDevices] = useState<DiscoveredDisplay[]>([]);
  const [discoveryError, setDiscoveryError] = useState('');
  const searchEpoch = useRef(0);
  const closeDiscovery = () => { ++searchEpoch.current; setDiscovering(false); setSearching(false); };
  useEffect(() => () => { ++searchEpoch.current; }, []);
  useIonViewWillLeave(closeDiscovery, []);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSave({ ip: ip.trim() });
  };
  const discover = async () => {
    const id = ++searchEpoch.current;
    setDevices([]); setDiscoveryError(''); setDiscovering(true);
    if (!isTauri()) { setDiscoveryError('网页调试不支持局域网搜索，请输入 IPv4 地址'); setSearching(false); return; }
    setSearching(true);
    try { const found = await invoke<DiscoveredDisplay[]>('discover_displays'); if (searchEpoch.current === id) setDevices(found); }
    catch (reason) { if (searchEpoch.current === id) setDiscoveryError(reason instanceof Error ? reason.message : String(reason)); }
    finally { if (searchEpoch.current === id) setSearching(false); }
  };

  return (
    <IonPage className="settings-page">
      <IonHeader>
        <IonToolbar className="settings-toolbar">
          <IonButtons slot="start"><IonBackButton defaultHref={homePath} text="返回" /></IonButtons>
          <IonTitle>设置</IonTitle>
        </IonToolbar>
      </IonHeader>
      <IonContent className="settings-content">
        <div className="settings-tab-bar"><IonSegment className="settings-tabs" value={tab} onIonChange={event => {
          const next = event.detail.value;
          if (next === 'connection' || next === 'camera' || next === 'baidu' || next === 'printer') setTab(next);
        }} aria-label="设置分类">
          <IonSegmentButton value="connection"><IonLabel>大屏连接</IonLabel></IonSegmentButton>
          <IonSegmentButton value="camera"><IonLabel>摄像头</IonLabel></IonSegmentButton>
          <IonSegmentButton value="baidu"><IonLabel>云服务配置</IonLabel></IonSegmentButton>
          <IonSegmentButton value="printer"><IonLabel>打印机</IonLabel></IonSegmentButton>
        </IonSegment></div>
        {tab === 'connection' && <form onSubmit={submit}>
          <IonList inset className="settings-list">
            <IonItem lines="none">
              <IonIcon slot="start" icon={radioOutline} color={status === '已连接' ? 'primary' : undefined} />
              <IonLabel>
                <h2>展厅大屏</h2>
                <p>{status === '已连接' ? `已连接 ${displays} 块大屏` : status}</p>
              </IonLabel>
            </IonItem>
          </IonList>
          <IonList inset className="settings-list">
            <IonItem>
              <IonInput label="Windows 地址" labelPlacement="stacked" placeholder="192.168.1.100" value={ip} onIonInput={event => setIp(event.detail.value || '')} inputmode="decimal" autocapitalize="off" autocorrect="off" />
              <IonButton slot="end" fill="outline" type="button" onClick={discover}>搜索</IonButton>
            </IonItem>
          </IonList>
          {error && <p className="connection-error" role="alert">{error}</p>}
          <IonButton expand="block" type="submit" className="save-connection">保存连接</IonButton>
        </form>}
        {tab === 'camera' && <CameraSettings host={value.ip} rpc={rpc} />}
        {tab === 'baidu' && <BaiduCloudSettings />}
        {tab === 'printer' && <PrinterSettings />}
        <IonModal isOpen={discovering} onDidDismiss={closeDiscovery}>
          <IonHeader><IonToolbar><IonTitle>搜索 Windows 大屏</IonTitle><IonButtons slot="end"><IonButton onClick={closeDiscovery}>关闭</IonButton></IonButtons></IonToolbar></IonHeader>
          <IonContent><IonList inset>{devices.length ? devices.map(device => <IonItem button key={device.ip} onClick={() => { setIp(device.ip); closeDiscovery(); }}><IonLabel><h2>{device.name}</h2><p>{device.ip}</p></IonLabel></IonItem>) : <IonItem><IonLabel className="ion-text-wrap"><span role={discoveryError ? 'alert' : 'status'}>{discoveryError || (searching ? '正在搜索局域网设备…' : '没有发现 Windows 大屏')}</span></IonLabel></IonItem>}</IonList></IonContent>
        </IonModal>
      </IonContent>
    </IonPage>
  );
}
