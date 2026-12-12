// @vitest-environment jsdom
import { renderHook, cleanup, act } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useResourceCatalog } from './useResourceCatalog';
import { parseCatalog } from './resourceCatalog';
const transport = vi.hoisted(() => ({ rpc: vi.fn(), subscribe: vi.fn() }));
vi.mock('../sync/TransportContext', () => ({ useTransport: () => transport }));
const image = {url:'/zoomify/abc123/',width:49969,height:27750};
const catalog = {locations:[1,2,3].map((i,index)=>({id:`place-${i}`,label:['左屏','中屏','右屏'][index],images:[image,image]})),maps:[1,2,3,4,5,6,7,8,9,10].map(i=>({...image,id:`map-${i}`,label:`图${i}`}))};
const progress={phase:'processing',completed:3,total:11,currentFile:'图1.jpg',elapsedMs:1234,message:'正在处理原图'};
let publish: (value: unknown) => void;
const unsubscribe = vi.fn();
beforeEach(() => {
  vi.useFakeTimers(); unsubscribe.mockReset();
  transport.rpc.mockReset().mockImplementation(() => new Promise(() => {}));
  transport.subscribe.mockReset().mockImplementation((topic, listener) => { if (topic === 'resources') publish = listener; return unsubscribe; });
  vi.stubGlobal('WebSocket', vi.fn()); vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
it('未连接不请求，连接后复用同步 RPC 和通知，断线隐藏目录', () => {
  const hook = renderHook(({enabled}) => useResourceCatalog('192.168.1.2', enabled, false), {initialProps:{enabled:false}});
  expect(transport.rpc).not.toHaveBeenCalled();
  hook.rerender({enabled:true});
  expect(transport.rpc).toHaveBeenCalledWith('resources.snapshot', {}, 10000, expect.any(AbortSignal));
  expect(transport.subscribe).toHaveBeenCalledWith('resources', expect.any(Function));
  act(() => publish({progress:{...progress,phase:'ready',completed:11},catalog}));
  expect(hook.result.current.catalog).toEqual(catalog);
  hook.rerender({enabled:false});
  expect(hook.result.current.catalog).toBeNull(); expect(unsubscribe).toHaveBeenCalled();
  expect(WebSocket).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
});
it('已有目录时收到进度或详细错误立即显示，不创建其他连接', () => {
  const hook = renderHook(() => useResourceCatalog('192.168.1.2',true,true));
  act(() => publish({progress:{...progress,phase:'ready',completed:11},catalog}));
  const error={...progress,phase:'error',message:'处理失败',error:'vips.exe 退出状态 1：无法解码原图',logPath:'C:\\地图资源\\.cache\\资源处理记录.txt'};
  act(() => publish({progress:error,catalog:null}));
  expect(hook.result.current.progress).toEqual(error); expect(hook.result.current.catalog).toEqual(catalog);
  expect(fetch).not.toHaveBeenCalled(); expect(WebSocket).not.toHaveBeenCalled();
});
it('RPC 超时显示实际地址，失败后一秒只重试 RPC', async () => {
  transport.rpc.mockRejectedValueOnce(new Error('Windows 请求超时'));
  const hook = renderHook(() => useResourceCatalog('192.168.1.2',true,false));
  await act(async () => {});
  expect(hook.result.current.progress?.error).toContain('192.168.1.2:8787');
  expect(hook.result.current.progress?.error).toContain('请求超时');
  transport.rpc.mockResolvedValueOnce({progress:{...progress,phase:'ready',completed:11},catalog});
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(hook.result.current.catalog).toEqual(catalog); expect(transport.rpc).toHaveBeenCalledTimes(2);
});
it('退出后旧响应和消息不能覆盖状态，取消重试及在途请求', async () => {
  let resolve: (value: unknown) => void = () => {};
  transport.rpc.mockImplementationOnce(() => new Promise(done => {resolve = done;}));
  const hook = renderHook(() => useResourceCatalog('192.168.1.2',true,false));
  const signal = transport.rpc.mock.calls[0][3] as AbortSignal;
  hook.unmount();
  await act(async () => { resolve({progress,catalog:null}); publish({progress,catalog:null}); await vi.advanceTimersByTimeAsync(10000); });
  expect(signal.aborted).toBe(true); expect(unsubscribe).toHaveBeenCalled(); expect(transport.rpc).toHaveBeenCalledTimes(1);
});
it('ready 缺少目录明确报错，后续通知恢复', () => {
  const hook = renderHook(() => useResourceCatalog('192.168.1.2',true,false));
  act(() => publish({progress:{...progress,phase:'ready',completed:11},catalog:null}));
  expect(hook.result.current.progress?.error).toContain('目录'); expect(hook.result.current.progress?.error).toContain('192.168.1.2:8787');
  act(() => publish({progress:{...progress,phase:'ready',completed:11},catalog}));
  expect(hook.result.current.catalog).toEqual(catalog); expect(vi.getTimerCount()).toBe(0);
});
it('总数零的缺图错误完整显示，处理失败由服务端重试而非轮询', () => {
  const hook = renderHook(() => useResourceCatalog('192.168.1.2',true,false));
  const error={phase:'error',completed:0,total:0,elapsedMs:0,message:'地图准备失败，修复文件后自动重试',error:'缺少原始图片：左屏/1',logPath:'C:\\地图资源\\.cache\\资源处理记录.txt'};
  act(() => publish({progress:error,catalog:null}));
  expect(hook.result.current.progress).toEqual(error);
  act(() => vi.advanceTimersByTime(600000)); expect(transport.rpc).toHaveBeenCalledTimes(1);
});
it('新通知优先于初次请求的旧快照', async () => {
  let resolve: (value: unknown) => void = () => {};
  transport.rpc.mockImplementationOnce(() => new Promise(done => {resolve = done;}));
  const hook = renderHook(() => useResourceCatalog('192.168.1.2',true,false));
  act(() => publish({progress:{...progress,phase:'ready',completed:11},catalog}));
  await act(async () => resolve({progress,catalog:null}));
  expect(hook.result.current.progress?.phase).toBe('ready');
});
it('拒绝非法进度、非法目录和跨域瓦片，保留各自原图尺寸', () => {
  const hook = renderHook(() => useResourceCatalog('192.168.1.2',true,false));
  act(() => publish({bad:true})); expect(hook.result.current.progress?.error).toContain('格式无效');
  expect(parseCatalog(catalog)).toEqual(catalog);
  expect(parseCatalog({...catalog,maps:[...catalog.maps,...catalog.maps.slice(0,1)]})).toBeNull();
  expect(parseCatalog({...catalog,maps:[{...image,url:'http://other/'}]})).toBeNull();
  expect(parseCatalog({...catalog,locations:[]})).toBeNull();
  const original={...catalog,locations:catalog.locations.map(p=>({...p,images:[image,{...image,width:79219,height:46250}]}))};
  expect(parseCatalog(original)).toEqual(original);
});
