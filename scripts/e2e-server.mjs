// 测试代理只记录请求；目录、切片和同步均由生产 Rust 实现提供。
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {WebSocket,WebSocketServer} from 'ws';
import {appendFile,mkdir,writeFile} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {createOriginals} from './create-e2e-originals.mjs';
const dir=resolve(process.env.E2E_REPORT_DIR||(process.env.EXHIBITION_WORK_DIR ? resolve(process.env.EXHIBITION_WORK_DIR,'e2e') : 'tmp/e2e'));await mkdir(dir,{recursive:true});
const children=[];const logs=resolve(dir,'http-requests.ndjson');await writeFile(logs,'');
const host=process.env.E2E_SERVER_IP||'127.0.0.1';
function launch(command,args,env={}){
  const environment={...process.env};
  for(const [key,value] of Object.entries(env)){
    // Windows 环境变量不区分大小写，必须同时去掉旧 Path，不能让它掩盖精简后的 PATH。
    if(process.platform==='win32')for(const existing of Object.keys(environment))if(existing.toLowerCase()===key.toLowerCase())delete environment[existing];
    environment[key]=value;
  }
  const child=spawn(command,args,{stdio:'inherit',env:environment});children.push(child);child.on('error',e=>{console.error(e);process.exitCode=1;});return child;
}
let proxy;let windowsPid=null;
if(process.env.E2E_WINDOWS_APP){
  // 只精简已安装应用的环境，不影响 Node/Playwright 等开发验收工具。
  const env=process.platform==='win32'?{PATH:`${process.env.SystemRoot}\\System32;${process.env.SystemRoot}`,EXHIBITION_VIPS:'Z:\\禁止外部组件\\vips.exe'}:{};
  windowsPid=launch(process.env.E2E_WINDOWS_APP,[],env).pid;
}else{
  const root=resolve(dir,'originals');await createOriginals(root);
  const binary=process.env.E2E_NATIVE_BINARY;
  if(binary)launch(resolve(binary),[root,process.env.VIPS_BIN||'vips',`${host}:1431`,'8790']);
  else launch('cargo',['run','--locked','--manifest-path','tests/native/Cargo.toml','--',root,process.env.VIPS_BIN||'vips',`${host}:1431`,'8790'],{CARGO_TARGET_DIR:resolve('tmp/native-test-target'),CARGO_BUILD_JOBS:'2'});
  proxy=createServer((_req,res)=>{res.writeHead(404);res.end();});
  const sockets=new WebSocketServer({server:proxy,maxPayload:24*1024*1024});
  sockets.on('connection',(client,request)=>{
    const upstream=new WebSocket(`ws://${host}:8790`);
    const queued=[], pending=new Map();
    const audit=(text)=>{const value=JSON.parse(String(text));if(value.type==='rpc'&&value.method==='resources.tile')pending.set(value.id,value.params.path);};
    client.on('message',(data,isBinary)=>{audit(data);if(upstream.readyState===WebSocket.OPEN)upstream.send(data,{binary:isBinary});else queued.push({data,isBinary});});
    upstream.on('open',()=>{for(const {data,isBinary} of queued)upstream.send(data,{binary:isBinary});queued.length=0;});
    upstream.on('message',(data,isBinary)=>{
      const value=JSON.parse(String(data));
      if(value.type==='rpc_result'&&pending.has(value.sourceId)){
        void appendFile(logs,JSON.stringify({time:new Date().toISOString(),url:pending.get(value.sourceId),status:value.error?500:200,bytes:value.result?.data?.length||0,userAgent:request.headers['user-agent']})+'\n');pending.delete(value.sourceId);
      }
      if(client.readyState===WebSocket.OPEN)client.send(data,{binary:isBinary});
    });
    upstream.on('error',()=>client.close());client.on('error',()=>upstream.terminate());
    client.on('close',()=>upstream.terminate());upstream.on('close',()=>client.close());
  });
  proxy.listen(8787,host);

}
let closing=false;
function close(){if(closing)return;closing=true;proxy?.close();for(const child of children)child.kill();setTimeout(()=>process.exit(),1000).unref();}
process.on('SIGTERM',close);process.on('SIGINT',close);

// 安装后的 Windows 首次启动可能较慢；握手成功后才让 Playwright 开始用例。
async function waitForSync(){
  const deadline=Date.now()+120000;let lastError;
  while(!closing&&Date.now()<deadline){
    const socket=new WebSocket(`ws://${host}:8787`);
    try{
      await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('同步握手未返回快照')),1000);
        const finish=callback=>value=>{clearTimeout(timer);callback(value);};
        socket.once('error',finish(reject));
        socket.once('open',()=>socket.send(JSON.stringify({id:1,type:'hello',role:'display',room:'exhibition-e2e-readiness',pageId:'comparison'})));
        socket.on('message',bytes=>{try{if(JSON.parse(String(bytes)).type==='snapshot')finish(resolve)();}catch(error){finish(reject)(error);}});
      });
      return;
    }catch(error){lastError=error;}
    finally{socket.terminate();}
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw Error(`测试前同步服务未就绪：${host}:8787；${lastError}`);
}
try{await waitForSync();}catch(error){close();throw error;}
if(!process.env.E2E_NO_FRONTEND)launch(process.execPath,[resolve('node_modules/vite/bin/vite.js'),'preview','--host','127.0.0.1','--port',process.env.E2E_FRONTEND_PORT||'1430','--strictPort']);
await writeFile(resolve(dir,'server.json'),JSON.stringify({host,frontendPort:Number(process.env.E2E_FRONTEND_PORT||1430),windowsApp:process.env.E2E_WINDOWS_APP||null,windowsPid}));
setInterval(()=>{},1000);
