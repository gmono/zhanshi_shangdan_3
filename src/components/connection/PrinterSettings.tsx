import { useCallback, useEffect, useRef, useState } from 'react';
import { IonButton, IonButtons, IonContent, IonHeader, IonInput, IonItem, IonLabel, IonList, IonModal, IonTitle, IonToolbar } from '@ionic/react';
import { emptyPrinter, nativePrinterApi, normalizePrinter, printerValidation, type DiscoveredPrinter, type PrinterApi, type PrinterCapabilities, type PrinterConfig } from './printerConfig';

type Phase = 'loading' | 'ready' | 'testing' | 'passed' | 'saving';
export function PrinterSettings({ api = nativePrinterApi }: { api?: PrinterApi }) {
  const [draft, setDraft] = useState<PrinterConfig>(emptyPrinter);
  const [phase, setPhase] = useState<Phase>('loading');
  const [message, setMessage] = useState('');
  const [error, setError] = useState(false);
  const [grant, setGrant] = useState<{ token: string; fingerprint: string; expires: number }>();
  const [capabilities, setCapabilities] = useState<PrinterCapabilities>();
  const [showSearch, setShowSearch] = useState(false);
  const [searching, setSearching] = useState(false);
  const [devices, setDevices] = useState<DiscoveredPrinter[]>([]);
  const [searchMessage, setSearchMessage] = useState('');
  const epoch = useRef(0);
  const searchEpoch = useRef(0);
  const current = useRef(draft);
  const fingerprint = JSON.stringify(normalizePrinter(draft));
  const cancelRequests = useCallback(() => { ++epoch.current; ++searchEpoch.current; }, []);
  const invalidate = useCallback(() => { ++epoch.current; setGrant(undefined); }, []);
  useEffect(() => {
    const id = ++epoch.current;
    void api.load().then(config => {
      if (epoch.current !== id) return;
      current.current = config || { ...emptyPrinter }; setDraft(current.current);
      setMessage(config ? '已读取保存的打印机' : '请选择或填写打印机');
    }).catch(reason => { if (epoch.current === id) { setError(true); setMessage(String(reason instanceof Error ? reason.message : reason)); } })
      .finally(() => { if (epoch.current === id) setPhase('ready'); });
    return cancelRequests;
  }, [api, cancelRequests]);
  useEffect(() => {
    if (!grant) return;
    const timer = setTimeout(() => { invalidate(); setPhase('ready'); setMessage('连接测试已过期，请重新测试'); }, Math.max(0, grant.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [grant, invalidate]);
  const change = (config: PrinterConfig) => { invalidate(); current.current = config; setDraft(config); setCapabilities(undefined); setPhase('ready'); setError(false); setMessage('尚未保存，请测试连接后保存'); };
  const discover = async () => {
    const id = ++searchEpoch.current; setShowSearch(true); setSearching(true); setDevices([]); setSearchMessage('');
    try { const result = await api.discover(); if (searchEpoch.current === id) { setDevices(result); setSearchMessage(result.length ? '' : '未找到打印机，请确认设备在线、已启用 IPP/AirPrint，或手动填写地址'); } }
    catch (reason) { if (searchEpoch.current === id) setSearchMessage(reason instanceof Error ? reason.message : String(reason)); }
    finally { if (searchEpoch.current === id) setSearching(false); }
  };
  const test = async () => {
    invalidate(); const id = epoch.current; const config = normalizePrinter(current.current); const validation = printerValidation(config);
    if (validation) { setError(true); setMessage(validation); return; }
    setPhase('testing'); setCapabilities(undefined); setError(false); setMessage('正在连接打印机…');
    try {
      const result = await api.test(config);
      if (epoch.current !== id) return;
      if (!result.testToken || !Number.isFinite(result.expiresInMs) || result.expiresInMs <= 0) throw Error('打印机测试响应无效');
      setGrant({ token: result.testToken, fingerprint: JSON.stringify(config), expires: Date.now() + result.expiresInMs });
      setCapabilities(result.capabilities); setPhase('passed'); setMessage('测试通过，请点击保存打印机');
    } catch (reason) { if (epoch.current === id) { setPhase('ready'); setError(true); setMessage(reason instanceof Error ? reason.message : String(reason)); } }
  };
  const save = async () => {
    if (!grant || grant.fingerprint !== JSON.stringify(normalizePrinter(current.current)) || grant.expires <= Date.now()) { invalidate(); setPhase('ready'); setError(true); setMessage('请先测试当前打印机'); return; }
    const id = epoch.current; setPhase('saving'); setError(false);
    try { const value = await api.save(normalizePrinter(current.current), grant.token); if (epoch.current === id) { current.current = value; setDraft(value); setGrant(undefined); setPhase('ready'); setMessage('打印机已保存'); } }
    catch (reason) { if (epoch.current === id) { setGrant(undefined); setPhase('ready'); setError(true); setMessage(reason instanceof Error ? reason.message : String(reason)); } }
  };
  const locked = phase === 'loading' || phase === 'saving';
  return <section className="printer-settings" aria-label="打印机设置">
    <h2>打印机</h2>
    <IonList inset className="settings-list">
      <IonItem><IonLabel>局域网打印机</IonLabel><IonButton type="button" slot="end" fill="outline" disabled={locked || searching} onClick={() => void discover()}>搜索打印机</IonButton></IonItem>
      <IonItem><IonInput label="打印机名称" labelPlacement="stacked" value={draft.name} disabled={locked} maxlength={160} onIonInput={event => change({ ...current.current, name: event.detail.value || '' })} /></IonItem>
      <IonItem><IonInput label="打印机地址" labelPlacement="stacked" value={draft.uri} disabled={locked} placeholder="ipp://192.168.1.60:631/ipp/print" autocapitalize="off" autocorrect="off" onIonInput={event => change({ ...current.current, uri: event.detail.value || '' })} /></IonItem>
    </IonList>
    {message && <p className={`printer-message${error ? ' is-error' : ''}`} role={error ? 'alert' : 'status'}>{message}</p>}
    {capabilities && <IonList inset className="settings-list"><IonItem><IonLabel className="ion-text-wrap"><h3>{capabilities.name}</h3><p>{capabilities.state} · {capabilities.acceptingJobs ? '可接收任务' : '暂不接收任务'}</p></IonLabel></IonItem></IonList>}
    <div className="printer-settings-actions">
      <IonButton type="button" fill="outline" disabled={locked || phase === 'testing'} onClick={() => void test()}>{phase === 'testing' ? '测试中…' : '测试连接'}</IonButton>
      <IonButton type="button" disabled={phase !== 'passed' || !grant || grant.fingerprint !== fingerprint} onClick={() => void save()}>{phase === 'saving' ? '保存中…' : '保存打印机'}</IonButton>
    </div>
    <IonModal isOpen={showSearch} onDidDismiss={() => { ++searchEpoch.current; setSearching(false); setShowSearch(false); }}>
      <IonHeader><IonToolbar><IonTitle>搜索打印机</IonTitle><IonButtons slot="end"><IonButton onClick={() => setShowSearch(false)}>关闭</IonButton></IonButtons></IonToolbar></IonHeader>
      <IonContent><IonList inset>{devices.length ? devices.map(device => <IonItem button key={device.uri} onClick={() => { change({ name: device.name, uri: device.uri }); setShowSearch(false); }}><IonLabel className="ion-text-wrap"><h2>{device.name}</h2><p>{device.model}{device.location ? ' · ' + device.location : ''}</p><p>{device.uri}</p></IonLabel></IonItem>) : <IonItem><IonLabel className="ion-text-wrap">{searching ? '正在搜索局域网打印机…' : searchMessage}</IonLabel></IonItem>}</IonList></IonContent>
    </IonModal>
  </section>;
}
