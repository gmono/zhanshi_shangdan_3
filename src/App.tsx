import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { IonApp, IonButton, IonContent, IonIcon, IonPage, IonRouterOutlet, setupIonicReact, useIonRouter, useIonViewWillEnter, useIonViewWillLeave } from '@ionic/react';
import { IonReactRouter } from '@ionic/react-router';
import { arrowBackOutline, cameraOutline, mapOutline, settingsOutline } from 'ionicons/icons';
import { Route, useLocation } from 'react-router-dom';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { getRole } from './platform/role';
import { MapStage } from './map/MapStage';
import { evenSplits, initialState, leftEdgeSplits } from './map/config';
import { initialCamera } from './map/initialCamera';
import type { ResourceCatalog } from './map/resourceCatalog';
import { useSync } from './sync/useSync';
import { TransportContext } from './sync/TransportContext';
import { ConnectionPanel } from './components/connection/ConnectionPanel';
import { CameraReset } from './components/CameraReset';
import { CameraPage } from './components/CameraPage';
import { PhotoPreview } from './components/photo/PhotoPreview';
import './photo/photo.css';
import type { PhotoSession } from './photo/photoPipeline';
import type { PhotoPreview as FinalPhoto } from './photo/preview';
const PhotoEditorPage = lazy(() => import('./components/photo/PhotoEditorPage'));
import { TabletExit } from './components/TabletExit';
import { useResourceCatalog } from './map/useResourceCatalog';
import { ResourceStatus } from './map/ResourceStatus';
import type { ResourceProgress } from './map/resourceProgress';
import '@ionic/react/css/core.css';
import '@ionic/react/css/normalize.css';
import '@ionic/react/css/structure.css';
import '@ionic/react/css/typography.css';
import '@ionic/react/css/palettes/dark.class.css';
import './styles.css';

setupIonicReact({ mode: 'ios', swipeBackEnabled: true });
const role = getRole();
const controller = role === 'controller';
type Sync = ReturnType<typeof useSync>;
export default function App() {
  const sync = useSync(role);
  const transport = useMemo(() => ({ rpc: sync.rpc, subscribe: sync.subscribe }), [sync.rpc, sync.subscribe]);
  useEffect(() => {
    if (!controller && isTauri()) void invoke('start_sync_relay', { port: 8787 }).catch(() => undefined);
  }, []);
  return <TransportContext.Provider value={transport}><IonApp className="ion-palette-dark">
    {controller ? <IonReactRouter><ControllerRoutes sync={sync} /></IonReactRouter> : <DisplayApp sync={sync} />}
  </IonApp></TransportContext.Provider>;
}

function DisplayApp({ sync }: { sync: Sync }) {
  const resources = useResourceCatalog('127.0.0.1', true, true);
  const catalog = resources.catalog;
  useLayoutEffect(() => {
    const preventMenu = (event: MouseEvent) => event.preventDefault();
    document.addEventListener('contextmenu', preventMenu, true);
    return () => document.removeEventListener('contextmenu', preventMenu, true);
  }, []);
  useEffect(() => {
    if (isTauri()) void invoke('set_display_fullscreen', { enabled: true }).catch(() => undefined);
  }, []);
  const camera = sync.state.page === 'camera';
  const editing = sync.state.page === 'camera-edit';
  return <IonPage className="display-page"><IonContent className="display-content" scrollY={false} scrollX={false}>
    {editing ? <PhotoPreview photo={sync.state.photo} /> : camera ? <CameraPage controller={false} rpc={sync.rpc} /> : catalog && <MapStage state={sync.state} interactive showErrors={false} onChange={sync.update} catalog={catalog} tileHost="127.0.0.1" />}
    {!camera && !editing && (!catalog || resources.progress?.phase === 'error') && <ResourceStatus message={resources.message} progress={resources.progress} />}
  </IonContent></IonPage>;
}

function ControllerRoutes({ sync }: { sync: Sync }) {
  const route = useLocation();
  const router = useIonRouter();
  const outlet = useRef<HTMLIonRouterOutletElement>(null);
  const [navigating, setNavigating] = useState(false);
  const { update } = sync;
  const latestState = useRef(sync.state);
  const preparedPage = useRef<string | null>(null);
  const followedPage = useRef<string | null>(null);
  const previousPath = useRef(route.pathname);
  latestState.current = sync.state;
  const connected = sync.status === '已连接';
  const [photoSession, setPhotoSession] = useState<PhotoSession | null>(null);
  const photoSessionRef = useRef<PhotoSession | null>(null);
  const [capturing, setCapturing] = useState(false);
  const captureGuard = useRef(false);
  const captureEpoch = useRef(0);
  const currentPath = useRef(route.pathname); currentPath.current = route.pathname;
  const connectionReady = useRef(connected); connectionReady.current = connected;
  useEffect(() => {
    const element = outlet.current;
    const handler = element?.swipeHandler;
    if (route.pathname !== '/camera-edit' || !element || !handler) return;
    element.swipeHandler = { ...handler, canStart: () => false };
    return () => { element.swipeHandler = handler; };
  }, [route.pathname]);
  const resources = useResourceCatalog(sync.connection.ip, connected, false);
  const catalog = resources.catalog;
  useLayoutEffect(() => {
    const element = outlet.current;
    if (!element) return;
    const willChange = () => setNavigating(true);
    const didChange = () => setNavigating(false);
    element.addEventListener('ionNavWillChange', willChange);
    element.addEventListener('ionNavDidChange', didChange);
    return () => {
      element.removeEventListener('ionNavWillChange', willChange);
      element.removeEventListener('ionNavDidChange', didChange);
    };
  }, []);
  const preparePage = useCallback((targetPage: string) => {
    if (targetPage === 'comparison') {
      update({ ...initialState, outerSplits: evenSplits(catalog?.locations.length || 3), innerSplits: catalog ? catalog.locations.map(place => leftEdgeSplits(place.images.length)) : initialState.innerSplits }, targetPage, { replace: true });
      preparedPage.current = targetPage;
      return;
    }
    if (targetPage === 'camera') {
      update({ page: 'camera', comparison: false, photo: null }, targetPage);
      preparedPage.current = targetPage;
      return;
    }
    const map = catalog?.maps.find(item => item.id === targetPage);
    const camera = map ? initialCamera() : undefined;
    update({ page: targetPage, comparison: false, ...(camera ? {
      mapViews: { ...latestState.current.mapViews, [targetPage]: camera },
    } : {}) }, targetPage);
    preparedPage.current = targetPage;
  }, [catalog, update]);
  const publishFinal = useCallback((photo: FinalPhoto) => {
    if (photoSessionRef.current?.id !== photo.photoId || latestState.current.page !== 'camera-edit' || latestState.current.photo?.photoId !== photo.photoId) return;
    update({ photo }, 'camera-edit', { activate: false });
  }, [update]);
  const abandonPhoto = useCallback(() => {
    ++captureEpoch.current; captureGuard.current = false; setCapturing(false);
    photoSessionRef.current = null; setPhotoSession(null);
    preparePage('camera'); router.push(`/camera${route.search}`, 'back', 'replace');
  }, [preparePage, router, route.search]);
  const capture = useCallback(async () => {
    if (captureGuard.current) return;
    if (!connectionReady.current) throw new Error('大屏连接已断开');
    captureGuard.current = true; setCapturing(true);
    const epoch = ++captureEpoch.current;
    try {
      const pipeline = await import('./photo/photoPipeline');
      const { photoId } = await import('./photo/backgroundLibrary');
      const original = await pipeline.capturePhoto(sync.rpc);
      if (epoch !== captureEpoch.current || currentPath.current !== '/camera') return;
      if (!connectionReady.current) throw new Error('大屏连接已断开');
      const session: PhotoSession = { id: photoId(), original, foreground: null, phase: 'processing', error: '' };
      photoSessionRef.current = session; setPhotoSession(session);
      update({ page: 'camera-edit', comparison: false, photo: { photoId: session.id, resourceId: null, version: 0 } }, 'camera-edit');
      preparedPage.current = 'camera-edit';
      router.push(`/camera-edit${route.search}`, 'forward', 'push');
      try {
        // 只在这一次用户拍照操作中调用；窗口同步、页面挂载及换背景都不得再次调用。
        const foreground = await pipeline.extractPerson(session);
        if (epoch === captureEpoch.current && photoSessionRef.current?.id === session.id) {
          const ready: PhotoSession = { ...session, foreground, phase: 'ready' }; photoSessionRef.current = ready; setPhotoSession(ready);
        }
      } catch (reason) {
        if (epoch === captureEpoch.current && photoSessionRef.current?.id === session.id) {
          const failed: PhotoSession = { ...session, phase: 'error', error: reason instanceof Error ? reason.message : String(reason) }; photoSessionRef.current = failed; setPhotoSession(failed);
        }
      }
    } finally { if (epoch === captureEpoch.current) { captureGuard.current = false; setCapturing(false); } }
  }, [router, route.search, sync.rpc, update]);
  const pageId = route.pathname === '/' ? 'comparison' : route.pathname === '/camera' ? 'camera' : route.pathname === '/camera-edit' ? 'camera-edit' : catalog?.maps.find(page => route.pathname === `/map/${page.id}`)?.id;
  useLayoutEffect(() => {
    // 转场完成后再跟随最新共享页，避免进出生命周期交错隐藏当前页面。
    if (navigating) return;
    const oldPath = previousPath.current;
    const pathChanged = oldPath !== route.pathname;
    previousPath.current = route.pathname;
    if (!connected || (!catalog && !['camera', 'camera-edit'].includes(latestState.current.page)) || route.pathname === '/settings') {
      preparedPage.current = null;
      followedPage.current = null;
      return;
    }
    // 本机按钮已准备状态时，由该次导航完成路由，不再重复发起远端跟随。
    if (preparedPage.current && pageId !== preparedPage.current) return;
    if (followedPage.current) {
      // 远端换页只移动路由，不复位视角或向母线再次发布。
      if (pageId !== followedPage.current) return;
      followedPage.current = null;
    } else if (pageId && pathChanged && oldPath !== '/settings') {
      // 按钮已在导航前发布；Ionic 返回手势及浏览器返回在这里发布。
      if (preparedPage.current !== pageId) {
        preparePage(pageId);
        preparedPage.current = null;
        return;
      }
    }
    preparedPage.current = null;
    const targetPage = latestState.current.page;
    if (pageId === targetPage || (targetPage !== 'comparison' && targetPage !== 'camera' && targetPage !== 'camera-edit' && !catalog?.maps.some(page => page.id === targetPage))) return;
    followedPage.current = targetPage;
    const home = targetPage === 'comparison';
    const path = home ? '/' : targetPage === 'camera' ? '/camera' : targetPage === 'camera-edit' ? '/camera-edit' : `/map/${targetPage}`;
    router.push(`${path}${route.search}`, home ? 'back' : 'forward', home ? 'pop' : pageId === 'comparison' ? 'push' : 'replace');
  }, [pageId, preparePage, connected, catalog, sync.state.page, route.pathname, route.search, router, navigating]);
  const showExit = route.pathname === '/' && sync.state.page === 'comparison';
  const showCamera = showExit && connected;
  return <div className={`controller-shell${showExit ? ' has-tablet-exit' : ''}${showCamera ? ' has-tablet-camera' : ''}`}><IonRouterOutlet ref={outlet}>
    <Route exact path="/" render={() => <MapPage pageId="comparison" state={sync.state} update={sync.update} connected={connected} tileHost={sync.connection.ip} catalog={catalog} resourceMessage={resources.message} progress={resources.progress} />} />
    <Route exact path="/map/:pageId" render={({ match }) => <MapPage key={match.params.pageId} pageId={match.params.pageId} state={sync.state} update={sync.update} connected={connected} tileHost={sync.connection.ip} catalog={catalog} resourceMessage={resources.message} progress={resources.progress} />} />
    <Route exact path="/settings" render={() => <ConnectionPanel value={sync.connection} onSave={sync.configure} status={sync.status} displays={sync.peers.displays} error={sync.error} homePath={`/${route.search}`} rpc={sync.rpc} />} />
    <Route exact path="/camera" render={() => <IonPage className="controller-page"><IonContent className="controller-content" scrollY={false} scrollX={false}><main className="map-frame"><CameraPage controller rpc={sync.rpc} disabled={navigating || !connected || capturing || route.pathname !== '/camera'} capturing={capturing} onCapture={capture} onBack={() => { preparePage('comparison'); router.push(`/${route.search}`, 'back', 'pop'); }} /></main></IonContent></IonPage>} />
    <Route exact path="/camera-edit" render={() => <IonPage className="controller-page photo-editor-page"><IonContent className="controller-content" scrollY={false} scrollX={false}><Suspense fallback={<div className="photo-display" />}><PhotoEditorPage session={photoSession} shared={sync.state.photo} rpc={sync.rpc} active={route.pathname === '/camera-edit' && sync.state.page === 'camera-edit'} connected={connected} onPublish={publishFinal} onAbandon={abandonPhoto} /></Suspense></IonContent></IonPage>} />
  </IonRouterOutlet>
    {connected && catalog && resources.progress?.phase !== 'error' && pageId !== 'camera' && pageId !== 'camera-edit' && <CameraReset state={sync.state} pageId={pageId} catalog={catalog} disabled={navigating} onChange={update} />}
    {showExit && <TabletExit disabled={navigating} />}
    {showCamera && <IonButton className="camera-entry" disabled={navigating} onClick={() => { preparePage('camera'); router.push(`/camera${route.search}`, 'forward', 'push'); }}><IonIcon slot="start" icon={cameraOutline} />拍照</IonButton>}
    <FloatingControls pathname={route.pathname} search={route.search} catalog={catalog} preparePage={preparePage} navigating={navigating} /></div>;
}

function MapPage({ state, update, pageId, connected, tileHost, catalog, resourceMessage, progress }: { state: Sync['state']; update: Sync['update']; pageId: string; connected: boolean; tileHost: string; catalog: ResourceCatalog | null; resourceMessage: string; progress?: ResourceProgress | null }) {
  const router = useIonRouter();
  const frame = useRef<HTMLElement>(null);
  const change = useCallback((patch: Parameters<Sync['update']>[0]) => update(patch, pageId), [pageId, update]);
  useIonViewWillLeave(() => { if (frame.current) frame.current.style.display = 'none'; }, []);
  useIonViewWillEnter(() => { if (frame.current) frame.current.style.display = 'block'; }, []);
  return <IonPage className="controller-page">
    <IonContent className="controller-content" scrollY={false} scrollX={false}><main className="map-frame" ref={frame}>{connected && catalog ? <>
      <MapStage state={state} interactive active onChange={change} pageId={pageId} tileHost={tileHost} catalog={catalog} />
      {progress?.phase === 'error' && <ResourceStatus message={resourceMessage} progress={progress} />}
    </> : connected ? <ResourceStatus message={resourceMessage} progress={progress} /> : <IonButton className="connection-required" fill="clear" expand="full" onClick={() => router.push(`/settings${location.search}`, 'forward', 'push')}>连接 Windows 大屏</IonButton>}</main></IonContent>
  </IonPage>;
}

function FloatingControls({ pathname, search, catalog, preparePage, navigating }: { pathname: string; search: string; catalog: ResourceCatalog | null; preparePage: (pageId: string) => void; navigating: boolean }) {
  const router = useIonRouter();
  const comparison = pathname === '/';
  const pageId = pathname.split('/')[2];
  const mapPages = catalog?.maps || [];
  return <div className="floating-controls" hidden={pathname === '/settings' || pathname === '/camera' || pathname === '/camera-edit'} role="region" aria-label="地图操作面板">
    {comparison ? <nav className="map-page-buttons" aria-label="地图页面">
      {mapPages.map(page => <IonButton key={page.id} fill="clear" disabled={navigating} onClick={() => {
        preparePage(page.id);
        router.push(`/map/${page.id}${search}`, 'forward', 'push');
      }}><IonIcon slot="start" icon={mapOutline} />{page.label}</IonButton>)}
    </nav> : <>
      <IonButton fill="clear" disabled={navigating} onClick={() => { preparePage('comparison'); router.push(`/${search}`, 'back', 'pop'); }}><IonIcon slot="start" icon={arrowBackOutline} />返回</IonButton>
      <span className="floating-page-title">{mapPages.find(page => page.id === pageId)?.label}</span>
    </>}
    <IonButton className="floating-settings" fill="clear" disabled={navigating} aria-label="打开设置" onClick={() => router.push(`/settings${search}`, 'forward', 'push')}><IonIcon slot="icon-only" icon={settingsOutline} /></IonButton>
  </div>;
}
