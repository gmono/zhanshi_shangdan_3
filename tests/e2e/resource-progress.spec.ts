import {test,expect,type Page} from '@playwright/test';
import {spawn} from 'node:child_process';
import {mkdir,mkdtemp} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {WebSocket} from 'ws';
import {connectRpc} from '../../scripts/ws-rpc.mjs';

async function resourceRoute(page:Page, initial:unknown, silent=false){
  let send=(_value:unknown)=>{}, disconnect=()=>{}, reads=0;
  await page.routeWebSocket(/ws:\/\/127\.0\.0\.1:8787/,client=>{
    const server=client.connectToServer();
    send=value=>client.send(JSON.stringify({type:'event',topic:'resources',value}));
    disconnect=()=>client.close({code:1012,reason:'测试中断同步连接'});
    client.onMessage(data=>{
      const value=JSON.parse(String(data));
      if(value.type==='rpc'&&value.method==='resources.snapshot'){
        reads++;
        if(!silent)client.send(JSON.stringify({type:'rpc_result',sourceId:value.id,result:initial}));
      }else server.send(data);
    });
    server.onMessage(data=>{
      const value=JSON.parse(String(data));
      if(value.type==='event'&&value.topic==='resources'){
        if(!silent)send(initial);
      }else client.send(data);
    });
  });
  return {send:(value:unknown)=>send(value),disconnect:()=>disconnect(),reads:()=>reads};
}
test('Windows 进度铺满窗口，详细错误及同步断线状态可见',async({page})=>{
  const progress={phase:'processing',completed:3,total:11,elapsedMs:12500,message:'正在解码原图并生成显示瓦片',currentFile:'图1.jpg'};
  const connection=await resourceRoute(page,{progress,catalog:null});
  await page.goto('/?role=display');
  await expect(page.getByText(/已完成 3 \/ 11/)).toBeVisible();
  await expect(page.getByRole('progressbar',{name:'地图准备进度'})).toBeVisible();
  const box=(await page.locator('.resource-status').boundingBox())!, viewport=page.viewportSize()!;
  expect(box.width).toBeGreaterThanOrEqual(viewport.width-1);expect(box.height).toBeGreaterThanOrEqual(viewport.height-1);
  connection.send({progress:{...progress,phase:'error',message:'地图准备失败',error:'图1.jpg\n退出状态：exit code 1\n错误输出：unexpected end of file'},catalog:null});
  await expect(page.locator('.resource-error')).toContainText('unexpected end of file');
  await expect(page.locator('.resource-error')).toContainText('exit code 1');
  await connection.disconnect();
  await expect(page.locator('.resource-error')).toContainText('127.0.0.1:8787');
});
test('缺少原图时实际 Rust 推送零总数错误',async({page})=>{
  const base=resolve(process.env.EXHIBITION_WORK_DIR||'tmp/e2e');await mkdir(base,{recursive:true});
  const root=await mkdtemp(join(base,'missing-original-'));
  const binary=process.env.E2E_NATIVE_BINARY||resolve('tmp/native-test-target/debug/exhibition-resource-test-server');
  const child=spawn(binary,[root,process.env.VIPS_BIN||'vips','127.0.0.1:1438','8798'],{stdio:'pipe'});
  const sockets:WebSocket[]=[];let rpc:Awaited<ReturnType<typeof connectRpc>>|undefined;
  try{
    await expect.poll(async()=>{try{rpc ||= await connectRpc('ws://127.0.0.1:8798');return (await rpc.call('resources.snapshot')).progress.phase;}catch{return '';}}).toBe('error');
    rpc?.close();
    await page.routeWebSocket(/ws:\/\/127\.0\.0\.1:8787/,client=>{
      const server=new WebSocket('ws://127.0.0.1:8798');sockets.push(server);const queue:Array<string|Buffer>=[];
      client.onMessage(data=>{if(server.readyState===WebSocket.OPEN)server.send(data);else queue.push(data);});
      server.on('open',()=>{for(const data of queue)server.send(data);});
      server.on('message',data=>client.send(String(data)));server.on('error',()=>client.close());client.onClose(()=>server.terminate());
    });
    await page.goto('/?role=display');
    await expect(page.locator('.resource-error')).toContainText('缺少原始图片');
    await expect(page.locator('.resource-error')).toContainText(join(root,'左屏'));
    await expect(page.getByText(/错误记录：/)).toContainText('资源处理记录.txt');
    await expect(page.getByRole('progressbar')).toHaveCount(0);await expect(page.locator('.resource-status')).not.toContainText('NaN');
  }finally{rpc?.close();for(const socket of sockets)socket.terminate();if(child.exitCode===null){const exit=new Promise(done=>child.once('exit',done));child.kill();await exit;}}
});
test('同步已连接但资源 RPC 没有返回时十秒报错，随后只重试 RPC',async({page})=>{
  await page.clock.install();const connection=await resourceRoute(page,null,true);
  await page.goto('/?role=display');
  await expect.poll(connection.reads).toBeGreaterThan(0);
  await page.clock.fastForward(10000);
  await expect(page.locator('.resource-error')).toContainText('请求超时');
  await expect(page.locator('.resource-error')).toContainText('127.0.0.1:8787');
  const previous=connection.reads();await page.clock.fastForward(1000);await expect.poll(connection.reads).toBeGreaterThan(previous);
});
for(const role of ['controller','display'])test(`${role} 已显示地图后同步断开显示错误并保留展示缓存`,async({page})=>{
  let disconnect=async()=>{};
  await page.addInitScript(()=>localStorage.setItem('exhibition-connection-v2',JSON.stringify({ip:'127.0.0.1'})));
  await page.routeWebSocket(/ws:\/\/127\.0\.0\.1:8787/,client=>{
    const server=client.connectToServer();
    disconnect=async()=>{await client.close({code:1012,reason:'测试中断同步连接'});await server.close();};
  });
  await page.goto(`/?role=${role}`);await expect(page.locator('.map-stage[data-page="comparison"]')).toBeVisible();
  await disconnect();
  if(role==='controller')await expect(page.getByRole('button',{name:'连接 Windows 大屏',exact:true})).toBeVisible();
  else{await expect(page.locator('.resource-error')).toContainText('127.0.0.1:8787');await expect(page.locator('.map-stage[data-page="comparison"]')).toHaveCount(1);}
});
