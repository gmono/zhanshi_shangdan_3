import { useEffect, useRef, useState } from 'react';
import { IonAlert, IonButton, IonIcon, IonSpinner } from '@ionic/react';
import { arrowBackOutline, imagesOutline, printOutline, trashOutline } from 'ionicons/icons';
import { getPrintJob, printPhoto, type PrintJob } from '../../photo/printing';
import { useHistory } from 'react-router-dom';
import { backgroundLibrary, importBackground, type BackgroundImage } from '../../photo/backgroundLibrary';
import { composePhoto, publishPhoto, type PhotoSession } from '../../photo/photoPipeline';
import type { PhotoPreview as Preview } from '../../photo/preview';
import { PhotoPreview } from './PhotoPreview';
import type { Rpc } from '../../sync/rpcClient';

function useBlobUrl(blob: Blob | null) {
  const [value, setValue] = useState('');
  useEffect(() => {
    if (!blob) { setValue(''); return; }
    const url = URL.createObjectURL(blob); setValue(url);
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return value;
}
function BackgroundCard({ image, selected, onSelect, onDelete }: { image: BackgroundImage; selected: boolean; onSelect: () => void; onDelete: () => void }) {
  const url = useBlobUrl(image.thumbnail);
  return <div className={`photo-background-card${selected ? ' is-selected' : ''}`}>
    <button className="photo-background-choice" type="button" aria-pressed={selected} onClick={onSelect}>{url && <img src={url} alt="" draggable={false} />}<span>{image.name}</span></button>
    <button className="photo-background-delete" type="button" aria-label={`删除背景：${image.name}`} onClick={onDelete}><IonIcon icon={trashOutline} /></button>
  </div>;
}
interface Props { session: PhotoSession | null; shared?: Preview | null; rpc: Rpc; active: boolean; connected: boolean; onPublish: (photo: Preview) => void; onAbandon: () => void }
export default function PhotoEditorPage({ session, shared, rpc, active, connected, onPublish, onAbandon }: Props) {
  const owner = !!session && shared?.photoId === session.id;
  const [library, setLibrary] = useState<BackgroundImage[]>([]);
  const [selected, setSelected] = useState('original');
  const [rendered, setRendered] = useState<{ id: string; blob: Blob } | null>(null);
  const [error, setError] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [printConfirm, setPrintConfirm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [printJob, setPrintJob] = useState<PrintJob | null>(null);
  const [printNotice, setPrintNotice] = useState('');
  const [deleting, setDeleting] = useState<BackgroundImage | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const epoch = useRef(0);
  const alive = useRef(true);
  const currentActive = useRef(active); currentActive.current = active;
  const unblock = useRef<(() => void) | null>(null);
  const history = useHistory();
  const original = useBlobUrl(session?.original || null);
  const final = useBlobUrl(rendered?.blob || null);
  const sessionId = session?.id;
  const currentSession = useRef(sessionId); currentSession.current = sessionId;
  const printTicket = printJob?.ticket;
  const canQuery = printJob?.canQuery;

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { setSelected('original'); setError(''); setPrintJob(null); setPrintNotice(''); setSubmitting(false); setPrintConfirm(false); }, [sessionId]);
  useEffect(() => {
    if (!active || !owner || !printTicket || !canQuery) return;
    let canceled = false; let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + 60000;
    const poll = async () => {
      try {
        const result = await getPrintJob(printTicket);
        if (canceled) return;
        setPrintJob(result);
        if (['completed', 'canceled', 'failed'].includes(result.state)) return;
      } catch { if (!canceled) setPrintNotice('暂未读到任务状态，请先检查打印机，避免重复打印'); }
      if (!canceled && Date.now() < deadline) timer = setTimeout(() => void poll(), 3000);
      else if (!canceled) setPrintNotice('请在打印机处确认实际出纸，重新打印前先核对已有任务');
    };
    timer = setTimeout(() => void poll(), 1000);
    return () => { canceled = true; clearTimeout(timer); };
  }, [active, owner, printTicket, canQuery]);
  useEffect(() => {
    if (!active || !owner) return;
    let current = true;
    void backgroundLibrary.list().then(images => { if (current) setLibrary(images); }).catch(reason => { if (current) setError(String(reason instanceof Error ? reason.message : reason)); });
    return () => { current = false; };
  }, [active, owner]);
  useEffect(() => {
    if (!active) return;
    const stop = history.block(location => {
      if (currentActive.current && location.pathname !== '/camera-edit') { setConfirm(true); return false; }
    });
    unblock.current = stop;
    return () => { stop(); unblock.current = null; };
  }, [active, history]);
  useEffect(() => {
    const version = ++epoch.current;
    if (!active || !owner || !session?.foreground || session.phase !== 'ready' || !connected) { setSyncing(false); return; }
    const abort = new AbortController();
    setSyncing(true); setError('');
    const background = library.find(image => image.id === selected)?.image || null;
    void (async () => {
      try {
        const blob = await composePhoto(session.original, session.foreground!, background);
        if (abort.signal.aborted || version !== epoch.current) return;
        setRendered({ id: session.id, blob });
        const published = await publishPhoto(rpc, blob, session.id, version, abort.signal);
        if (!abort.signal.aborted && version === epoch.current) onPublish(published);
      } catch (reason) {
        if (!abort.signal.aborted && version === epoch.current) setError(reason instanceof Error ? reason.message : String(reason));
      } finally { if (!abort.signal.aborted && version === epoch.current) setSyncing(false); }
    })();
    return () => { abort.abort(); };
  }, [active, owner, session, selected, library, connected, rpc, onPublish]);

  async function importFiles(files: File[]) {
    if (!files.length || !owner || importing) return;
    setImporting(true); setError('');
    try {
      let last: BackgroundImage | undefined;
      for (const file of files) { last = await importBackground(file); }
      const images = await backgroundLibrary.list();
      if (alive.current) { setLibrary(images); if (last) setSelected(last.id); }
    } catch (reason) {
      if (alive.current) {
        setError(reason instanceof Error ? reason.message : String(reason));
        const images = await backgroundLibrary.list().catch(() => null);
        if (images && alive.current) setLibrary(images);
      }
    }
    finally { if (alive.current) setImporting(false); }
  }
  async function submitPrint() {
    if (!active || !owner || submitting || !session || rendered?.id !== session.id || syncing || session.phase !== 'ready') return;
    const id = session.id; const blob = rendered.blob;
    setSubmitting(true); setPrintNotice('');
    try { const result = await printPhoto(blob); if (alive.current && currentSession.current === id) setPrintJob(result); }
    catch (reason) { if (alive.current && currentSession.current === id) setPrintNotice(reason instanceof Error ? reason.message : String(reason)); }
    finally { if (alive.current && currentSession.current === id) setSubmitting(false); }
  }
  async function deleteBackground(image: BackgroundImage) {
    try {
      await backgroundLibrary.remove(image.id);
      if (alive.current) { if (selected === image.id) setSelected('original'); setLibrary(await backgroundLibrary.list()); }
    } catch (reason) { if (alive.current) setError(reason instanceof Error ? reason.message : String(reason)); }
  }
  return <main className="photo-editor" aria-label="照片编辑">
    <header className="photo-editor-header"><IonButton fill="clear" onClick={() => setConfirm(true)}><IonIcon slot="start" icon={arrowBackOutline} />返回拍照</IonButton><h1>编辑照片</h1></header>
    {owner && session ? <>
      <section className="photo-editor-stage" aria-label="照片"><img src={rendered?.id === session.id && final ? final : original} alt="照片" draggable={false} /></section>
      <footer className="photo-editor-library">
        <div className="photo-editor-library-heading"><span>背景图片库</span><div className="photo-editor-actions"><IonButton fill="clear" disabled={importing} onClick={() => input.current?.click()}><IonIcon slot="start" icon={imagesOutline} />{importing ? '正在导入…' : '导入图片'}</IonButton><IonButton fill="outline" disabled={printConfirm || submitting || syncing || importing || session.phase !== 'ready' || rendered?.id !== session.id || !connected} onClick={() => setPrintConfirm(true)}><IonIcon slot="start" icon={printOutline} />{submitting ? '提交中…' : printJob ? '再次打印' : '打印照片'}</IonButton></div></div>
        <input hidden ref={input} type="file" accept="image/*" multiple aria-label="导入背景图片" onChange={event => { const files = Array.from(event.currentTarget.files || []); event.currentTarget.value = ''; void importFiles(files); }} />
        <div className="photo-editor-backgrounds" role="group" aria-label="照片背景">
          <div className={`photo-background-card${selected === 'original' ? ' is-selected' : ''}`}><button className="photo-background-choice" type="button" aria-pressed={selected === 'original'} onClick={() => setSelected('original')}><img src={original} alt="" draggable={false} /><span>原始照片</span></button></div>
          {library.map(image => <BackgroundCard key={image.id} image={image} selected={selected === image.id} onSelect={() => setSelected(image.id)} onDelete={() => setDeleting(image)} />)}
        </div>
        {(session.phase === 'processing' || syncing) && <div className="photo-editor-progress" role="status"><IonSpinner name="dots" />{session.phase === 'processing' ? '照片处理中…' : '正在同步…'}</div>}
        {(error || session.error || !connected) && <p className="photo-editor-error" role="alert">{error || session.error || '大屏连接已断开'}</p>}
        {(printNotice || printJob) && <p className="photo-print-status" role="status">{printNotice || printJob?.message}</p>}
      </footer>
    </> : <PhotoPreview photo={shared} />}
    <IonAlert cssClass="photo-editor-alert" isOpen={printConfirm} header={printJob ? "确认再次打印？" : "打印当前照片？"} message={printJob ? "这会创建新任务并打印一份。请先检查已有任务及出纸，避免重复打印。" : "将向已保存的打印机提交一份横版 8×6 英寸照片。请确认已装入匹配纸张。"} backdropDismiss={false} buttons={[{ text: '取消', role: 'cancel' }, { text: '确认打印', role: 'confirm' }]} onDidDismiss={event => { setPrintConfirm(false); if (event.detail.role === 'confirm') void submitPrint(); }} />
    <IonAlert cssClass="photo-editor-alert" isOpen={confirm} header="放弃本次照片？" message={printJob || submitting ? "放弃后当前编辑不会保留；已发起的打印任务不会取消。" : "放弃后返回拍照，当前编辑内容不会保留。"} backdropDismiss={false} buttons={[{ text: '继续编辑', role: 'cancel' }, { text: '放弃照片', role: 'destructive' }]} onDidDismiss={event => { setConfirm(false); if (event.detail.role === 'destructive') { unblock.current?.(); onAbandon(); } }} />
    <IonAlert cssClass="photo-editor-alert" isOpen={!!deleting} header="删除此背景？" backdropDismiss={false} buttons={[{ text: '取消', role: 'cancel' }, { text: '删除', role: 'destructive' }]} onDidDismiss={event => { const image = deleting; setDeleting(null); if (event.detail.role === 'destructive' && image) void deleteBackground(image); }} />
  </main>;
}
