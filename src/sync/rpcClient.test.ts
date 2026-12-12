import {afterEach,expect,it,vi} from 'vitest';
import {RpcClient} from './rpcClient';
afterEach(()=>vi.useRealTimers());
it('并行结果按 sourceId 匹配，Windows 错误原样返回',async()=>{
  const rpc=new RpcClient();let id=0;rpc.connect(()=>++id);
  const first=rpc.request('camera.status'),second=rpc.request('camera.capture');
  rpc.receive({type:'rpc_result',sourceId:2,result:{data:'jpeg'}});
  rpc.receive({type:'rpc_result',sourceId:1,error:'摄像头未连接'});
  await expect(second).resolves.toEqual({data:'jpeg'});await expect(first).rejects.toThrow('摄像头未连接');
});
it('六图瓦片同时请求时排队并为镜头操作保留通道',async()=>{
  const rpc=new RpcClient(),sent:Array<{id:number;method:string}>=[];let id=0;
  rpc.connect(method=>{sent.push({id:++id,method});return id;});
  const tiles=Array.from({length:96},()=>rpc.request('resources.tile'));
  expect(sent).toHaveLength(12);
  const control=rpc.request('camera.control',{axis:'zoom',action:'stop'});
  expect(sent.at(-1)?.method).toBe('camera.control');
  rpc.receive({type:'rpc_result',sourceId:13,result:{ok:true}});await expect(control).resolves.toEqual({ok:true});
  for(let index=0;index<sent.length;index++){
    if(sent[index].method!=='resources.tile')continue;
    rpc.receive({type:'rpc_result',sourceId:sent[index].id,result:{data:'tile'}});
    await Promise.resolve();await Promise.resolve();await Promise.resolve();
  }
  expect(sent.filter(value=>value.method==='resources.tile')).toHaveLength(96);
  await expect(Promise.all(tiles)).resolves.toHaveLength(96);
});
it('队列取消和断线拒绝所有等待，重连不会重放旧请求',async()=>{
  const rpc=new RpcClient(),send=vi.fn(()=>send.mock.calls.length);rpc.connect(send);
  const abort=new AbortController();
  const pending=Array.from({length:20},()=>rpc.request('resources.tile',{},10000,abort.signal).catch(error=>error.message));
  abort.abort();expect(send).toHaveBeenCalledTimes(12);
  const next=rpc.request('camera.capture').catch(error=>error.message);
  rpc.disconnect('同步连接已断开');
  expect(await Promise.all(pending)).toEqual(Array(20).fill('请求已取消'));
  expect(await next).toBe('同步连接已断开');
  send.mockClear();rpc.connect(send);await Promise.resolve();expect(send).not.toHaveBeenCalled();
});
it('请求超时只拒绝所属请求，迟到结果不覆盖新请求',async()=>{
  vi.useFakeTimers();const rpc=new RpcClient();let id=0;rpc.connect(()=>++id);
  const first=rpc.request('camera.capture',{},500).catch(error=>error.message);
  await vi.advanceTimersByTimeAsync(500);expect(await first).toContain('超时');
  const second=rpc.request('camera.status');rpc.receive({type:'rpc_result',sourceId:1,result:'旧结果'});
  rpc.receive({type:'rpc_result',sourceId:2,result:'当前状态'});await expect(second).resolves.toBe('当前状态');
});
