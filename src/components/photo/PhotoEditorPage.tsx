import { useEffect, useRef, useState } from 'react';
import { IonAlert, IonButton, IonIcon, IonSpinner } from '@ionic/react';
import { arrowBackOutline, imagesOutline, trashOutline } from 'ionicons/icons';
import { useHistory } from 'react-router-dom';
import { backgroundLibrary, importBackground, type BackgroundImage } from '../../photo/backgroundLibrary';
import { composePhoto, publishPhoto, type PhotoSession } from '../../photo/photoPipeline';
import type { PhotoPreview as Preview } from '../../photo/preview';
import { PhotoPreview } from './PhotoPreview';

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
interface Props { session: PhotoSession | null; shared?: Preview | null; host: string; active: boolean; connected: boolean; onPublish: (photo: Preview) => void; onAbandon: () => void }
export default function PhotoEditorPage({ session, shared, host, active, connected, onPublish, onAbandon }: Props) {
  const owner = !!session && shared?.photoId === session.id;
  const [library, setLibrary] = useState<BackgroundImage[]>([]);
  const [selected, setSelected] = useState('original');
  const [rendered, setRendered] = useState<{ id: string; blob: Blob } | null>(null);
  const [error, setError] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [confirm, setConfirm] = useState(false);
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

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { setSelected('original'); setError(''); }, [sessionId]);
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
        const published = await publishPhoto(host, blob, session.id, version, abort.signal);
        if (!abort.signal.aborted && version === epoch.current) onPublish(published);
      } catch (reason) {
        if (!abort.signal.aborted && version === epoch.current) setError(reason instanceof Error ? reason.message : String(reason));
      } finally { if (!abort.signal.aborted && version === epoch.current) setSyncing(false); }
    })();
    return () => { abort.abort(); };
  }, [active, owner, session, selected, library, connected, host, onPublish]);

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
        <div className="photo-editor-library-heading"><span>背景图片库</span><IonButton fill="clear" disabled={importing} onClick={() => input.current?.click()}><IonIcon slot="start" icon={imagesOutline} />{importing ? '正在导入…' : '导入图片'}</IonButton></div>
        <input hidden ref={input} type="file" accept="image/*" multiple aria-label="导入背景图片" onChange={event => { const files = Array.from(event.currentTarget.files || []); event.currentTarget.value = ''; void importFiles(files); }} />
        <div className="photo-editor-backgrounds" role="group" aria-label="照片背景">
          <div className={`photo-background-card${selected === 'original' ? ' is-selected' : ''}`}><button className="photo-background-choice" type="button" aria-pressed={selected === 'original'} onClick={() => setSelected('original')}><img src={original} alt="" draggable={false} /><span>原始照片</span></button></div>
          {library.map(image => <BackgroundCard key={image.id} image={image} selected={selected === image.id} onSelect={() => setSelected(image.id)} onDelete={() => setDeleting(image)} />)}
        </div>
        {(session.phase === 'processing' || syncing) && <div className="photo-editor-progress" role="status"><IonSpinner name="dots" />{session.phase === 'processing' ? '照片处理中…' : '正在同步…'}</div>}
        {(error || session.error || !connected) && <p className="photo-editor-error" role="alert">{error || session.error || '大屏连接已断开'}</p>}
      </footer>
    </> : <PhotoPreview host={host} photo={shared} />}
    <IonAlert cssClass="photo-editor-alert" isOpen={confirm} header="放弃本次照片？" message="放弃后返回拍照，当前编辑内容不会保留。" backdropDismiss={false} buttons={[{ text: '继续编辑', role: 'cancel' }, { text: '放弃照片', role: 'destructive' }]} onDidDismiss={event => { setConfirm(false); if (event.detail.role === 'destructive') { unblock.current?.(); onAbandon(); } }} />
    <IonAlert cssClass="photo-editor-alert" isOpen={!!deleting} header="删除此背景？" backdropDismiss={false} buttons={[{ text: '取消', role: 'cancel' }, { text: '删除', role: 'destructive' }]} onDidDismiss={event => { const image = deleting; setDeleting(null); if (event.detail.role === 'destructive' && image) void deleteBackground(image); }} />
  </main>;
}
