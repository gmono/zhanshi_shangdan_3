// 生成客户手册图表与实际界面截图。设备、照片和本地 IPC 使用明确示意资料，不作硬件验收证据。
import { chromium, devices, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, readdir, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { once } from 'node:events';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = resolve(root, 'out/客户操作手册');
await Promise.all(['图表', '截图', '图表源文件'].map(name => mkdir(join(output, name), { recursive: true })));
const mermaidRoot = resolve(root, 'tmp/manual-tools/node_modules/mermaid/dist');
if (!existsSync(join(mermaidRoot, 'mermaid.esm.min.mjs'))) throw Error('请先在 tmp/manual-tools 的独立 package.json 中安装 mermaid@11.12.2');
const toolServer = createServer(async (request, response) => {
  response.setHeader('Access-Control-Allow-Origin', '*');
  if (request.url === '/render') { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end('<!doctype html><meta charset="utf-8"><style>body{margin:0;background:white;font-family:"Noto Sans CJK SC",sans-serif}#chart{display:inline-block;padding:24px}</style><div id="chart"></div>'); return; }
  const file = resolve(mermaidRoot, '.' + decodeURIComponent((request.url || '').replace(/^\/mermaid/, '')));
  if (!file.startsWith(mermaidRoot + '/')) { response.writeHead(403); response.end(); return; }
  try { response.setHeader('Content-Type', extname(file) === '.mjs' || extname(file) === '.js' ? 'text/javascript' : 'application/octet-stream'); response.end(await readFile(file)); }
  catch { response.writeHead(404); response.end(); }
});
await new Promise(resolve => toolServer.listen(0, '127.0.0.1', resolve));
const toolPort = toolServer.address().port;
const executablePath = process.env.E2E_CHROMIUM_EXECUTABLE || '/home/phnics/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome';
const browser = await chromium.launch({ executablePath });
let application;
let displaySocket;
let displayHeartbeat;
try {
  const chartPage = await browser.newPage({ viewport: { width: 1800, height: 1400 }, deviceScaleFactor: 2 });
  await chartPage.goto(`http://127.0.0.1:${toolPort}/render`);
  await chartPage.evaluate(async port => {
    const { default: mermaid } = await import(`http://127.0.0.1:${port}/mermaid/mermaid.esm.min.mjs`);
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'base', themeVariables: { fontFamily: 'Noto Sans CJK SC, sans-serif', fontSize: '24px', primaryColor: '#eef2f4', primaryBorderColor: '#617481', primaryTextColor: '#20313d', lineColor: '#617481', secondaryColor: '#e3ecf2', tertiaryColor: '#f5f6f7', clusterBkg: '#fafbfc', clusterBorder: '#b7c2c9' }, flowchart: { useMaxWidth: false, htmlLabels: true, nodeSpacing: 32, rankSpacing: 45, wrappingWidth: 350, subGraphTitleMargin: { top: 10, bottom: 18 } } });
    window.manualMermaid = mermaid;
  }, toolPort);
  for (const [index, name] of (await readdir(join(root, 'docs/客户操作手册/图表源文件'))).filter(n => n.endsWith('.mmd')).entries()) {
    const source = await readFile(join(root, 'docs/客户操作手册/图表源文件', name), 'utf8');
    const svg = await chartPage.evaluate(async ({ source, index }) => {
      const { svg } = await window.manualMermaid.render(`manualDiagram${index}`, source);
      document.querySelector('#chart').innerHTML = svg; return svg;
    }, { source, index });
    await writeFile(join(output, '图表', name.replace('.mmd', '.svg')), svg);
    await chartPage.locator('#chart').screenshot({ path: join(output, '图表', name.replace('.mmd', '.png')) });
    await copyFile(join(root, 'docs/客户操作手册/图表源文件', name), join(output, '图表源文件', name));
    console.log('Mermaid 图表完成：' + name);
  }
  const schematic = `<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="830" viewBox="0 0 1400 830"><rect width="1400" height="830" fill="#fff"/><style>text{font-family:'Noto Sans CJK SC',sans-serif;fill:#243642}.title{font-size:32px;font-weight:700}.label{font-size:25px}.note{font-size:21px;fill:#50616b}.box{fill:#f0f4f7;stroke:#708593;stroke-width:3}.line{stroke:#718b9a;stroke-width:5;fill:none}</style><defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="5" orient="auto"><path d="M0,0 L10,5 L0,10" fill="#718b9a"/></marker></defs><text x="700" y="52" text-anchor="middle" class="title">先认清四台设备，再填写对应地址</text><rect x="485" y="302" width="430" height="170" rx="22" class="box"/><text x="700" y="347" text-anchor="middle" class="title">现场局域网 / Wi-Fi</text><text x="700" y="390" text-anchor="middle" class="label">设备之间需要能够互相访问</text><text x="700" y="431" text-anchor="middle" class="note">网线与 Wi-Fi 可以同时使用</text><rect x="55" y="105" width="440" height="160" rx="20" class="box"/><text x="275" y="150" text-anchor="middle" class="title">iPad：操作与编辑</text><text x="275" y="196" text-anchor="middle" class="label">所有连接入口都在「设置」</text><text x="275" y="233" text-anchor="middle" class="note">拍照、换背景、确认打印</text><rect x="905" y="105" width="440" height="160" rx="20" class="box"/><text x="1125" y="150" text-anchor="middle" class="title">Windows：大屏展示</text><text x="1125" y="196" text-anchor="middle" class="label">例：192.168.1.100</text><text x="1125" y="233" text-anchor="middle" class="note">填入「大屏连接 → Windows 地址」</text><rect x="55" y="555" width="570" height="170" rx="20" class="box"/><text x="340" y="600" text-anchor="middle" class="title">摄像头：提供视频与照片</text><text x="340" y="645" text-anchor="middle" class="label">例：192.168.1.50</text><text x="340" y="684" text-anchor="middle" class="note">ONVIF 直接搜索；GB28181 需先注册</text><rect x="775" y="555" width="570" height="170" rx="20" class="box"/><text x="1060" y="600" text-anchor="middle" class="title">打印机：接收照片任务</text><text x="1060" y="645" text-anchor="middle" class="label">例：ipp://192.168.1.60:631/ipp/print</text><text x="1060" y="684" text-anchor="middle" class="note">「打印机」页签需要完整队列地址</text><path d="M460 265 L545 302 M940 265 L855 302 M520 472 L420 555 M880 472 L980 555" class="line"/><text x="700" y="785" text-anchor="middle" class="note">图中地址仅演示填写位置；以现场设备的实际地址、端口和队列为准。</text></svg>`;
  const paper = `<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="680" viewBox="0 0 1400 680"><rect width="1400" height="680" fill="white"/><style>text{font-family:'Noto Sans CJK SC',sans-serif;fill:#243642;font-size:27px}.title{font-size:32px;font-weight:700}.small{font-size:23px}</style><text x="700" y="55" text-anchor="middle" class="title">背景完整保留；比例不一致时留白</text><rect x="110" y="150" width="230" height="370" rx="10" fill="#b7ceda" stroke="#617b8b" stroke-width="3"/><circle cx="225" cy="260" r="45" fill="#f5f7f8"/><path d="M155 460 L155 380 Q225 305 295 380 L295 460 Z" fill="#f5f7f8"/><text x="225" y="575" text-anchor="middle">竖版背景 / 其他比例</text><path d="M415 330 L555 330 M530 305 L555 330 L530 355" stroke="#617b8b" stroke-width="7" fill="none"/><rect x="635" y="150" width="640" height="370" fill="#fff" stroke="#617b8b" stroke-width="4"/><rect x="840" y="150" width="230" height="370" fill="#b7ceda"/><circle cx="955" cy="260" r="45" fill="#f5f7f8"/><path d="M885 460 L885 380 Q955 305 1025 380 L1025 460 Z" fill="#f5f7f8"/><text x="735" y="347" text-anchor="middle" class="small">留白</text><text x="1172" y="347" text-anchor="middle" class="small">留白</text><text x="955" y="574" text-anchor="middle">横版 2400×1800 像素 · 300 DPI</text><text x="955" y="620" text-anchor="middle" class="small">8×6 英寸；打印时还会按设备实际边距完整放入</text></svg>`;
  for (const [name, svg] of [['04-设备连接示意', schematic], ['05-背景与照片比例', paper]]) {
    await chartPage.locator('#chart').evaluate((element, svg) => { element.innerHTML = svg; }, svg);
    await writeFile(join(output, '图表', name + '.svg'), svg);
    await chartPage.locator('#chart').screenshot({ path: join(output, '图表', name + '.png') });
  }
  await chartPage.close();
  if (process.argv.includes('--diagrams-only')) process.exitCode = 0;
  else {
    application = spawn(process.execPath, ['scripts/e2e-server.mjs'], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, E2E_SERVER_IP: '127.0.0.3', E2E_FRONTEND_PORT: '1451', E2E_REPORT_DIR: 'tmp/manual-capture', E2E_NATIVE_BINARY: resolve(root, 'tmp/native-test-target/debug/exhibition-resource-test-server'), VIPS_BIN: process.env.VIPS_BIN || resolve(root, 'tmp/vips-local/root/usr/bin/vips'), LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH || resolve(root, 'tmp/vips-local/root/usr/lib/x86_64-linux-gnu') } });
    const deadline = Date.now() + 150000;
    while (Date.now() < deadline) { try { if ((await fetch('http://127.0.0.1:1451')).ok) break; } catch {} await new Promise(resolve => setTimeout(resolve, 500)); }
    displaySocket = new WebSocket('ws://127.0.0.3:8787');
    await once(displaySocket, 'open');
    let messageId = 1;
    displaySocket.send(JSON.stringify({ id: messageId, type: 'hello', role: 'display', room: 'exhibition-main-room', pageId: 'comparison' }));
    displayHeartbeat = setInterval(() => { if (displaySocket.readyState === WebSocket.OPEN) displaySocket.send(JSON.stringify({ id: ++messageId, type: 'heartbeat', role: 'display', room: 'exhibition-main-room', pageId: 'comparison' })); }, 5000);
    const context = await browser.newContext({ ...devices['iPad Pro 11'], viewport: { width: 1194, height: 834 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    await page.addInitScript(() => {
      localStorage.setItem('exhibition-connection-v2', JSON.stringify({ ip: '192.168.1.100' }));
      const OriginalWebSocket = window.WebSocket;
      window.WebSocket = class extends OriginalWebSocket { constructor(url, protocols) { super(String(url).replace('192.168.1.100:8787', '127.0.0.3:8787'), protocols); } };
      Object.assign(window, { isTauri: true, __TAURI_OS_PLUGIN_INTERNALS__: { os_type: 'ios' }, __TAURI_INTERNALS__: { invoke: async (command, args) => {
        if (command === 'discover_displays') return [{ ip: '192.168.1.100', name: '展厅 Windows 大屏' }];
        if (command === 'printer_get_config') return null;
        if (command === 'printer_discover') return [{ name: '大厅照片打印机', uri: 'ipp://192.168.1.60:631/ipp/print', model: '网络照片打印机', location: '大厅' }];
        if (command === 'printer_test_connection') return { testToken: 'manual-printer-token', expiresInMs: 120000, capabilities: { name: args.config.name, state: '空闲', acceptingJobs: true, formats: ['application/pdf'], media: ['na_index-4x6-ext_6x8in'] } };
        if (command === 'printer_save_config') return args.config;
        if (command === 'baidu_cloud_get_config') return { configured: false, appId: '', hasApiKey: false, hasSecretKey: false };
        if (command === 'baidu_cloud_segment_photo') return { photoId: args.photoId, personNum: 1, foregroundBase64: window.manualPerson.foreground };
        if (command === 'printer_print_photo') return { ticket: args.requestId, state: 'submitted', message: '任务已提交，等待打印机处理', canQuery: true };
        if (command === 'printer_get_job') return { ticket: args.ticket, state: 'completed', message: '打印机报告任务完成，请检查实际出纸', canQuery: true };
        throw Error('截图未授权调用：' + command);
      } } });
    });
    await page.route('http://192.168.1.100:1421/**', route => route.continue({ url: route.request().url().replace('192.168.1.100', '127.0.0.3') }));
    const camera = { enabled: true, revision: 1, config: { protocol: 'onvif', address: '192.168.1.50', sipPort: 5060, deviceId: '', channelId: '', password: '', onvifPort: 80, onvifTls: false, servicePath: '/onvif/device_service', username: 'exhibition', profileToken: '' }, hasPassword: true, platform: { id: '34020000002000000001', domain: '3402000000', sipPort: 5060 } };
    const cameraDevices = [
      { protocol: 'onvif', name: '大厅摄像头（操作示意）', address: '192.168.1.50', onvifPort: 80, onvifTls: false, servicePath: '/onvif/device_service', registered: false },
      { protocol: 'onvif', name: '备用摄像头（操作示意）', address: '192.168.1.51', onvifPort: 80, onvifTls: false, servicePath: '/onvif/device_service', registered: false },
    ];
    await page.route('http://192.168.1.100:1422/camera/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/capture')) { const original = await page.evaluate(() => window.manualPerson.original); await route.fulfill({ contentType: 'image/jpeg', body: Buffer.from(original, 'base64') }); return; }
      if (path.endsWith('/config') && route.request().method() === 'POST') {
        camera.config = { ...route.request().postDataJSON().config, password: '' }; ++camera.revision;
      }
      const value = path.endsWith('/config') ? camera
        : path.endsWith('/devices') || path.endsWith('/discover') ? { devices: cameraDevices, message: '' }
        : path.endsWith('/test-connection') ? { testToken: 'manual-camera-token', expiresInMs: 120000, profiles: [{ token: 'main', name: '主码流 · 1920×1080' }, { token: 'sub', name: '子码流 · 640×360' }] }
        : path.endsWith('/status') ? { enabled: true, connected: true, streaming: true, revision: camera.revision, error: '', capabilities: { zoom: true, focus: true } }
        : { ok: true };
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    });
    const finals = new Map();
    await page.route('http://192.168.1.100:1422/photo-preview**', async route => {
      if (route.request().method() === 'POST') { const id = 'a'.repeat(64); finals.set(id, route.request().postDataBuffer()); await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ resourceId: id }) }); }
      else await route.fulfill({ contentType: 'image/jpeg', body: finals.get('a'.repeat(64)) || Buffer.alloc(0) });
    });
    const metadata = [];
    async function shot(name, selectors, clip) {
      const marks = [];
      for (const [index, selector] of selectors.entries()) { const box = await page.locator(selector).first().boundingBox(); if (box) marks.push({ number: index + 1, ...box }); }
      await page.screenshot({ path: join(output, '截图', name + '.png'), ...(clip ? { clip } : {}) });
      metadata.push({ file: name + '.png', scale: 2, clip: clip || { x: 0, y: 0 }, marks });
      console.log('界面截图完成：' + name);
    }
    await page.goto('http://127.0.0.1:1451/settings?role=controller');
    await page.getByRole('textbox', { name: 'Windows 地址', exact: true }).waitFor();
    await expect(page.getByText('已连接 1 块大屏', { exact: true })).toBeVisible();
    const settingClip = { x: 215, y: 0, width: 770, height: 700 };
    await shot('01-设置与大屏连接', ['ion-segment-button[value="connection"]', 'ion-input[label="Windows 地址"]', '.save-connection'], settingClip);
    await page.getByRole('button', { name: '搜索', exact: true }).click();
    await page.getByText('展厅 Windows 大屏', { exact: true }).waitFor();
    await shot('02-搜索Windows设备', ['ion-modal:visible ion-item']);
    await page.locator('ion-modal:visible ion-item').click();
    await page.locator('ion-modal:visible').waitFor({ state: 'hidden' });
    await page.locator('ion-segment-button[value="camera"]').click();
    await page.getByRole('region', { name: '摄像头设置' }).waitFor();
    await expect(page.locator('ion-input[label="摄像头地址"] input')).toHaveValue('192.168.1.50');
    await page.getByRole('button', { name: '搜索摄像头', exact: true }).waitFor({ state: 'visible' });
    await shot('03-摄像头设置', ['ion-button[aria-label="搜索摄像头"]', 'ion-input[label="摄像头地址"]', '.camera-settings-actions ion-button:first-child', '.save-camera'], { x: 205, y: 0, width: 790, height: 834 });
    await page.getByRole('button', { name: '搜索摄像头', exact: true }).click();
    await page.getByText('大厅摄像头（操作示意）', { exact: true }).waitFor();
    await shot('14-搜索摄像头', ['ion-modal:visible ion-item:first-child', 'ion-modal:visible ion-button:has-text("重新搜索")']);
    await page.getByText('大厅摄像头（操作示意）', { exact: true }).click();
    await page.locator('ion-modal:visible').waitFor({ state: 'hidden' });
    await page.getByRole('textbox', { name: '用户名', exact: true }).fill('exhibition');
    await page.locator('ion-input[label="密码"] input').fill('manual-example-only');
    await page.getByRole('button', { name: '测试连接', exact: true }).click();
    await expect(page.getByText('连接成功', { exact: true })).toBeVisible();
    await page.locator('ion-select').filter({ hasText: '视频通道' }).click();
    await page.getByRole('radio', { name: '主码流 · 1920×1080', exact: true }).click();
    await expect(page.locator('ion-popover:visible')).toHaveCount(0);
    await page.getByRole('button', { name: '测试连接', exact: true }).click();
    await expect(page.getByText('连接成功', { exact: true })).toBeVisible();
    await shot('15-视频通道与保存', ['ion-select:has-text("视频通道")', '.camera-settings-actions ion-button:first-child', '.save-camera'], { x: 205, y: 0, width: 790, height: 834 });
    await page.getByRole('button', { name: '保存摄像头配置', exact: true }).click();
    await expect(page.getByText('已保存', { exact: true })).toBeVisible();
    await page.locator('ion-segment-button[value="baidu"]').click();
    await page.getByRole('region', { name: '云服务配置' }).waitFor();
    await shot('04-云服务配置', ['ion-button:has-text("导入 JSON")', 'ion-input[label="App ID"]', '.baidu-cloud-actions'], settingClip);
    await page.locator('ion-segment-button[value="printer"]').click();
    await page.getByRole('button', { name: '搜索打印机', exact: true }).click();
    await page.getByText('大厅照片打印机', { exact: true }).waitFor();
    await shot('05-搜索打印机', ['ion-modal:visible ion-item']);
    await page.locator('ion-modal:visible ion-item').click();
    await page.locator('ion-modal:visible').waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '测试连接', exact: true }).click();
    await expect(page.locator('.printer-settings').getByText('连接成功', { exact: true })).toBeVisible();
    await shot('06-打印机测试与保存', ['ion-button:has-text("搜索打印机")', 'ion-input[label="打印机地址"]', '.printer-settings-actions ion-button:first-child', '.printer-settings-actions ion-button:last-child'], settingClip);
    await page.getByRole('button', { name: '保存打印机', exact: true }).click();
    await page.goto('http://127.0.0.1:1451/?role=controller');
    await page.locator('.camera-entry').waitFor();
    await shot('07-首页操作入口', ['.camera-entry', '.floating-settings']);
    const person = await page.evaluate(() => {
      const canvas = document.createElement('canvas'); canvas.width = 1200; canvas.height = 900; const ctx = canvas.getContext('2d');
      const draw = () => { ctx.fillStyle = '#d4b99e'; ctx.beginPath(); ctx.arc(600, 280, 115, 0, Math.PI * 2); ctx.fill(); ctx.fillStyle = '#374957'; ctx.beginPath(); ctx.arc(600, 240, 118, Math.PI, Math.PI * 2); ctx.fill(); ctx.fillStyle = '#e7edef'; ctx.beginPath(); ctx.moveTo(340,900); ctx.lineTo(360,610); ctx.quadraticCurveTo(600,390,840,610); ctx.lineTo(860,900); ctx.fill(); ctx.fillStyle = '#526979'; ctx.fillRect(555,490,90,410); };
      ctx.fillStyle = '#cedce2'; ctx.fillRect(0,0,1200,900); ctx.fillStyle = '#afc5ce'; ctx.fillRect(0,630,1200,270); draw(); const original = canvas.toDataURL('image/jpeg',.94).split(',')[1];
      ctx.clearRect(0,0,1200,900); draw(); const foreground = canvas.toDataURL('image/png').split(',')[1];
      ctx.fillStyle = '#d8e1da'; ctx.fillRect(0,0,1200,900); ctx.fillStyle = '#8daba7'; ctx.beginPath(); ctx.moveTo(0,620); ctx.lineTo(330,260); ctx.lineTo(700,650); ctx.lineTo(940,380); ctx.lineTo(1200,680); ctx.lineTo(1200,900); ctx.lineTo(0,900); ctx.fill(); const background = canvas.toDataURL('image/png').split(',')[1];
      window.manualPerson = { original, foreground }; return { original, foreground, background };
    });
    await page.locator('.camera-entry').click();
    await page.locator('.camera-shutter').waitFor();
    await shot('08-拍照与镜头遥控', ['.camera-remote-pad', '.camera-shutter', '.camera-remote-back']);
    await page.locator('.camera-shutter').click();
    await page.getByRole('main', { name: '照片编辑' }).waitFor();
    await page.getByRole('button', { name: '打印照片', exact: true }).waitFor();
    await page.getByLabel('导入背景图片').setInputFiles({ name: '山景背景.png', mimeType: 'image/png', buffer: Buffer.from(person.background,'base64') });
    await page.getByRole('button', { name: '山景背景', exact: true }).waitFor();
    await expect(page.getByRole('button', { name: '打印照片', exact: true })).toBeEnabled();
    await shot('09-编辑照片与背景库', ['.photo-editor-library-heading', '.photo-editor-backgrounds', '.photo-editor-actions ion-button:last-child']);
    await page.getByRole('button', { name: '打印照片', exact: true }).click();
    await page.locator('ion-alert:visible').waitFor();
    await shot('10-确认打印一份', ['ion-alert:visible .alert-message', 'ion-alert:visible .alert-button-role-confirm']);
    await page.locator('ion-alert:visible button').filter({ hasText: '确认打印' }).click();
    await page.getByText('打印机报告任务完成，请检查实际出纸', { exact: true }).waitFor();
    await shot('11-打印任务状态', ['.photo-print-status']);
    await writeFile(join(root, 'tmp/manual-tools/截图标注位置.json'), JSON.stringify(metadata,null,2));
    await context.close();
  }
} finally { clearInterval(displayHeartbeat); displaySocket?.close(); await browser.close(); toolServer.close(); if (application) application.kill('SIGTERM'); }
