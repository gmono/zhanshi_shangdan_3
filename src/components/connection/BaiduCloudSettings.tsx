import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { IonButton, IonIcon, IonInput, IonItem, IonLabel, IonList, useIonViewWillEnter, useIonViewWillLeave } from '@ionic/react';
import { cloudOutline, documentAttachOutline } from 'ionicons/icons';
import { baiduCloudValidation, emptyBaiduCloud, emptyBaiduSummary, nativeBaiduCloudApi, normalizeBaiduCloud, parseBaiduCloudJson, type BaiduCloudApi, type BaiduCloudConfig, type BaiduCloudSummary } from './baiduCloudConfig';

type Phase = 'ready' | 'loading' | 'testing' | 'passed' | 'saving';
const messageOf = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
export function BaiduCloudSettings({ api = nativeBaiduCloudApi }: { api?: BaiduCloudApi }) {
  const [draft, setDraft] = useState<BaiduCloudConfig>(emptyBaiduCloud);
  const [saved, setSaved] = useState<BaiduCloudSummary>(emptyBaiduSummary);
  const [phase, setPhase] = useState<Phase>('loading');
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const [grant, setGrant] = useState<{ token: string; expires: number; fingerprint: string }>();
  const fileInput = useRef<HTMLInputElement>(null);
  const current = useRef(draft);
  const epoch = useRef(0);
  const fingerprint = JSON.stringify(normalizeBaiduCloud(draft));
  const invalidate = useCallback(() => { ++epoch.current; setGrant(undefined); }, []);
  const load = useCallback(async () => {
    invalidate(); const id = epoch.current;
    current.current = { ...emptyBaiduCloud }; setDraft(current.current);
    setPhase('loading'); setMessage(''); setFailed(false);
    try {
      const summary = await api.load();
      if (epoch.current !== id) return;
      setSaved(summary);
      current.current = { ...emptyBaiduCloud, appId: summary.appId };
      setDraft(current.current);
    } catch (reason) {
      if (epoch.current !== id) return;
      setFailed(true); setMessage(messageOf(reason));
    } finally { if (epoch.current === id) setPhase('ready'); }
  }, [api, invalidate]);
  const clear = useCallback(() => {
    invalidate(); current.current = { ...emptyBaiduCloud }; setDraft(current.current); setMessage(''); setPhase('ready');
  }, [invalidate]);
  const dispose = useCallback(() => { ++epoch.current; }, []);
  useEffect(() => { void load(); return dispose; }, [load, dispose]);
  useIonViewWillEnter(() => { void load(); }, [load]);
  useIonViewWillLeave(clear, [clear]);
  useEffect(() => {
    if (!grant) return;
    const timer = setTimeout(() => { invalidate(); setPhase('ready'); setMessage('请重新测试连接'); }, Math.max(0, grant.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [grant, invalidate]);

  const change = (config: BaiduCloudConfig, imported = false) => {
    invalidate(); current.current = config; setDraft(config); setPhase('ready'); setFailed(false);
    setMessage(imported ? '已导入，待保存' : '');
  };
  const importFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    const id = ++epoch.current; setGrant(undefined);
    try {
      if (!file.name.toLowerCase().endsWith('.json')) throw new Error('请选择 JSON 配置文件');
      if (file.size > 32768) throw new Error('配置文件不能超过 32 KB');
      const config = parseBaiduCloudJson(await file.text());
      if (epoch.current !== id) return;
      change(config, true);
    } catch (reason) {
      if (epoch.current !== id) return;
      setPhase('ready'); setFailed(true); setMessage(messageOf(reason));
    }
  };
  const test = async () => {
    invalidate(); const id = epoch.current;
    const config = normalizeBaiduCloud(current.current);
    const validation = baiduCloudValidation(config, saved);
    if (validation) { setFailed(true); setMessage(validation); setPhase('ready'); return; }
    setPhase('testing'); setFailed(false); setMessage('');
    try {
      const result = await api.test(config);
      if (epoch.current !== id) return;
      if (!result.testToken || !Number.isFinite(result.expiresInMs) || result.expiresInMs <= 0) throw new Error('鉴权响应无效');
      setGrant({ token: result.testToken, expires: Date.now() + result.expiresInMs, fingerprint: JSON.stringify(config) });
      setPhase('passed'); setMessage('鉴权成功');
    } catch (reason) {
      if (epoch.current !== id) return;
      setPhase('ready'); setFailed(true); setMessage(messageOf(reason));
    }
  };
  const save = async () => {
    if (!grant || grant.expires <= Date.now() || grant.fingerprint !== JSON.stringify(normalizeBaiduCloud(current.current))) {
      invalidate(); setPhase('ready'); setFailed(true); setMessage('请先测试连接'); return;
    }
    const id = epoch.current;
    setPhase('saving'); setFailed(false); setMessage('');
    try {
      const summary = await api.save(normalizeBaiduCloud(current.current), grant.token);
      if (epoch.current !== id) return;
      setSaved(summary); setGrant(undefined);
      current.current = { ...emptyBaiduCloud, appId: summary.appId }; setDraft(current.current);
      setPhase('ready'); setMessage('已保存');
    } catch (reason) {
      if (epoch.current !== id) return;
      setGrant(undefined); setPhase('ready'); setFailed(true); setMessage(messageOf(reason));
    }
  };
  const locked = phase === 'loading' || phase === 'saving';
  const input = (label: string, key: 'appId' | 'apiKey' | 'secretKey') => <IonItem><IonInput
    label={label} labelPlacement="stacked" value={draft[key]} type={key === 'appId' ? 'text' : 'password'} inputmode={key === 'appId' ? 'numeric' : 'text'}
    autocapitalize="off" autocorrect="off" autocomplete="off" disabled={locked}
    placeholder={key !== 'appId' && saved.configured ? '已保存，留空保留' : undefined}
    onIonInput={event => change({ ...current.current, [key]: event.detail.value || '' })} /></IonItem>;
  return <section className="baidu-cloud-settings" aria-label="百度云配置">
    <h2>百度云配置</h2>
    <IonList inset className="settings-list">
      <IonItem lines="none"><IonIcon slot="start" icon={cloudOutline} /><IonLabel>人像分割</IonLabel>
        <IonButton type="button" slot="end" fill="outline" disabled={locked} onClick={() => fileInput.current?.click()}><IonIcon slot="start" icon={documentAttachOutline} />导入 JSON</IonButton>
      </IonItem>
      {input('App ID', 'appId')}
      {input('API Key', 'apiKey')}
      {input('Secret Key', 'secretKey')}
    </IonList>
    <input ref={fileInput} type="file" accept=".json,application/json" aria-label="选择百度云 JSON 配置文件" hidden onChange={event => void importFile(event)} />
    {message && <p className={`baidu-cloud-message${failed ? ' is-error' : ''}`} role={failed ? 'alert' : 'status'}>{message}</p>}
    <div className="baidu-cloud-actions">
      <IonButton type="button" fill="outline" disabled={locked || phase === 'testing'} onClick={() => void test()}>{phase === 'testing' ? '测试中…' : '测试连接'}</IonButton>
      <IonButton type="button" disabled={phase !== 'passed' || !grant || grant.fingerprint !== fingerprint} onClick={() => void save()}>{phase === 'saving' ? '保存中…' : '保存'}</IonButton>
    </div>
  </section>;
}
