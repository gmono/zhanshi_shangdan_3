// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { createElement, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CameraPage } from './CameraPage';
import { createCameraRenderer } from './cameraRenderer';

vi.mock('@ionic/react', () => ({
  IonButton: ({ children }: { children: ReactNode }) => createElement('button', {}, children),
  IonIcon: () => null,
}));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./useCameraStatus', () => ({ useCameraStatus: () => ({ value: { revision: 1 }, connected: true, message: '已连接', failed: false }) }));
vi.mock('./cameraRenderer', () => ({ createCameraRenderer: vi.fn() }));

const meta = { width: 320, height: 240, headerBytes: 64, slotBytes: 115200 };
const buffer = () => new ArrayBuffer(meta.headerBytes + 2 * meta.slotBytes);
let receive: ((event: { additionalData: unknown; getBuffer(): ArrayBuffer }) => void) | undefined;
const dispose = vi.fn();
const rpc = vi.fn().mockResolvedValue({});
beforeEach(() => {
  vi.mocked(createCameraRenderer).mockReset().mockReturnValue({ dispose });
  dispose.mockClear();
  rpc.mockReset().mockResolvedValue({});
  Object.defineProperty(window, 'chrome', { configurable: true, value: { webview: {
    addEventListener: (_: string, handler: typeof receive) => { receive = handler; },
    removeEventListener: () => { receive = undefined; },
  } } });
});
afterEach(() => { cleanup(); receive = undefined; vi.useRealTimers(); });
function emit(additionalData: unknown, shared = buffer()) {
  act(() => { receive!({ additionalData, getBuffer: () => shared }); });
}

describe('Windows 原生摄像头共享缓冲区', () => {
  it('直接接收 WebView2 已解析的元数据对象并启动预览', () => {
    render(createElement(CameraPage, { controller: false, rpc }));
    const shared = buffer(); emit(meta, shared);
    expect(createCameraRenderer).toHaveBeenCalledWith(expect.any(HTMLCanvasElement), shared, meta, expect.any(Function));
    act(() => { vi.mocked(createCameraRenderer).mock.calls[0][3](1); });
    expect(screen.queryByText('相机画面')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
  it('拒绝无效尺寸和不足以容纳两帧的缓冲区', () => {
    render(createElement(CameraPage, { controller: false, rpc }));
    emit({ ...meta, width: 321 });
    expect(createCameraRenderer).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('摄像头预览初始化失败：画面尺寸无效');
    emit(meta, new ArrayBuffer(64));
    expect(createCameraRenderer).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('摄像头预览初始化失败：视频缓冲区长度不足');
  });
  it('后续有效缓冲区清除初始化错误并在离页时释放渲染器', () => {
    const page = render(createElement(CameraPage, { controller: false, rpc }));
    emit(null);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    emit(meta);
    expect(createCameraRenderer).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    page.unmount();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

it('按住刷新镜头动作，松开停止且不再发送移动', async () => {
  vi.useFakeTimers();render(createElement(CameraPage,{controller:true,rpc}));
  const pad=screen.getByRole('application');
  fireEvent.keyDown(pad,{key:'ArrowRight'});await act(async()=>{});
  expect(rpc).toHaveBeenLastCalledWith('camera.control',{axis:'zoom',action:'in',speed:128},8000);
  await act(async()=>{await vi.advanceTimersByTimeAsync(1400);});
  expect(rpc).toHaveBeenCalledTimes(3);
  fireEvent.keyUp(pad,{key:'ArrowRight'});await act(async()=>{});
  expect(rpc).toHaveBeenLastCalledWith('camera.control',{axis:'zoom',action:'stop',speed:64},8000);
  const count=rpc.mock.calls.length;await act(async()=>{await vi.advanceTimersByTimeAsync(3000);});
  expect(rpc).toHaveBeenCalledTimes(count);
});
it('慢速响应时换轴仍先停止原轴，失焦清除持有动作',async()=>{
  let release:(value:unknown)=>void=()=>{};
  rpc.mockImplementationOnce(()=>new Promise(done=>{release=done;}));
  render(createElement(CameraPage,{controller:true,rpc}));const pad=screen.getByRole('application');
  fireEvent.keyDown(pad,{key:'ArrowRight'});fireEvent.keyDown(pad,{key:'ArrowUp'});
  expect(rpc).toHaveBeenCalledTimes(1);
  await act(async()=>{release({});});
  expect(rpc.mock.calls.map(call=>call[1])).toEqual([
    {axis:'zoom',action:'in',speed:128},{axis:'zoom',action:'stop',speed:64},{axis:'focus',action:'near',speed:128},
  ]);
  fireEvent(window,new Event('blur'));await act(async()=>{});
  expect(rpc).toHaveBeenLastCalledWith('camera.control',{axis:'focus',action:'stop',speed:64},8000);
});
