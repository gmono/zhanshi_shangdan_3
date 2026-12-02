import { test, expect, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
const transports: Server[] = [];
test.afterEach(async () => { for (const server of transports.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } });
const host = process.env.E2E_SERVER_IP || '127.0.0.1';

// 仅替代相机照片和原生云 IPC；生产路由、编辑器、IndexedDB、Canvas 与 Rust 同步母线保持真实。
test('iOS 收到 Windows 照片自动编辑，导入规范横图，Windows 只预览最终 JPEG', async ({ page, browser }) => {
  test.setTimeout(90000);
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => console.log('照片页错误：', error.message));
  await page.setViewportSize({ width: 1194, height: 834 });
  const fixtures = await page.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480;
    const context = canvas.getContext('2d')!; context.fillStyle = '#808080'; context.fillRect(0, 0, 640, 480);
    const original = canvas.toDataURL('image/jpeg').split(',')[1];
    context.clearRect(0, 0, 640, 480); context.fillStyle = '#c82828'; context.fillRect(260, 80, 120, 400);
    const foreground = canvas.toDataURL('image/png').split(',')[1];
    canvas.width = 100; canvas.height = 200; context.fillStyle = '#2468cc'; context.fillRect(0, 0, 100, 200);
    return { original, foreground, background: canvas.toDataURL('image/png').split(',')[1] };
  });
  let extractions = 0, captures = 0, uploaded = 0, prints = 0;
  await page.exposeFunction('__recordPhotoPrint', (args: { requestId: string; jpegBase64: string }) => {
    expect(args.requestId).toMatch(/^print-[a-f0-9]{32}$/);
    const jpeg = Buffer.from(args.jpegBase64, 'base64'); expect(jpeg.subarray(0, 2)).toEqual(Buffer.from([255, 216]));
    const jfif = jpeg.indexOf(Buffer.from('JFIF\0')); expect(jfif).toBeGreaterThan(0); expect([...jpeg.subarray(jfif + 7, jfif + 12)]).toEqual([1, 1, 44, 1, 44]);
    prints++; return { ticket: args.requestId, state: 'submitted', message: '任务已提交，等待打印机处理', canQuery: true };
  });
  const images = new Map<string, Buffer>();
  const states: string[] = [];
  const displayContext = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const display = await displayContext.newPage();
  const displayRequests: string[] = [];
  display.on('request', request => displayRequests.push(`${request.method()} ${request.url()}`));
  page.on('websocket', socket => socket.on('framesent', frame => states.push(String(frame.payload))));
  // WebKit 的路由拦截器不暴露 Blob 请求体，使用真实 HTTP 接收二进制，避免把测试限制误认为应用错误。
  const transportErrors: string[] = [];
  const transport = createServer((request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*'); response.setHeader('Access-Control-Allow-Headers', '*'); response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    if (request.method === 'OPTIONS') { response.end(); return; }
    if (request.method === 'POST') {
      const chunks: Buffer[] = []; request.on('data', chunk => chunks.push(chunk)); request.on('end', () => {
        const bytes = Buffer.concat(chunks);
        if (request.headers['x-photo-kind'] !== 'final-composite' || bytes[0] !== 255 || bytes[1] !== 216) transportErrors.push('预览传输内容不是最终 JPEG');
        const resourceId = createHash('sha256').update(bytes).digest('hex'); images.set(resourceId, bytes); uploaded++;
        response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ resourceId }));
      });
    } else { const bytes = images.get(request.url!.split('/').at(-1)!); response.writeHead(bytes ? 200 : 404, { 'Content-Type': 'image/jpeg' }); response.end(bytes); }
  });
  transports.push(transport); await new Promise<void>(resolve => transport.listen(0, '127.0.0.1', resolve));
  const transportPort = (transport.address() as { port: number }).port;
  async function previewTransport(target: Page) {
    await target.route(/http:\/\/.*:1422\/photo-preview(?:\/[a-f0-9]{64})?$/, route => route.continue({ url: route.request().url().replace(':1422/', `:${transportPort}/`) }));
  }
  await Promise.all([previewTransport(page), previewTransport(display)]);
  await page.exposeFunction('__recordPhotoExtraction', () => { extractions++; });
  await page.addInitScript(({ ip, foreground }) => {
    localStorage.setItem('exhibition-connection-v2', JSON.stringify({ ip }));
    Object.assign(window, { isTauri: true, __TAURI_OS_PLUGIN_INTERNALS__: { os_type: 'ios' }, __TAURI_INTERNALS__: { invoke: async (command: string, args: { photoId: string }) => {
      if (command === 'baidu_cloud_segment_photo') {
        await (window as unknown as { __recordPhotoExtraction: () => Promise<void> }).__recordPhotoExtraction();
        return { photoId: args.photoId, personNum: 1, foregroundBase64: foreground };
      }
      if (command === 'printer_print_photo') return (window as unknown as { __recordPhotoPrint: (args: unknown) => Promise<unknown> }).__recordPhotoPrint(args);
      if (command === 'printer_get_job') return { ticket: (args as unknown as { ticket: string }).ticket, state: 'completed', message: '打印机报告任务完成，请检查实际出纸', canQuery: true };
      throw new Error(`测试不允许调用 ${command}`);
    } } });
  }, { ip: host, foreground: fixtures.foreground });
  let release: (() => void) | undefined;
  const waitForPhoto: Promise<void> = new Promise(resolve => { release = resolve; });
  await page.route(/http:\/\/.*:1422\/camera\/capture$/, async route => {
    expect(route.request().method()).toBe('POST'); captures++; await waitForPhoto;
    await route.fulfill({ contentType: 'image/jpeg', body: Buffer.from(fixtures.original, 'base64') });
  });
  await page.goto('/?role=controller'); await display.goto('/?role=display');
  // 上一用例可能留下已同步页面；使用原有返回操作清理，不伪造应用状态。
  if (await page.getByRole('button', { name: '返回主页', exact: true }).isVisible().catch(() => false)) await page.getByRole('button', { name: '返回主页', exact: true }).click();
  await expect(page.locator('.camera-entry')).toBeVisible();
  await page.locator('.camera-entry').click();
  await expect(page.locator('.camera-shutter')).toBeEnabled();
  await page.locator('.camera-shutter').click();
  await expect.poll(() => captures).toBe(1);
  await expect(page).toHaveURL(/\/camera\?/);
  expect(extractions).toBe(0);
  release!();
  await expect(page.getByRole('main', { name: '照片编辑' })).toBeVisible();
  await expect(page).toHaveURL(/\/camera-edit\?/);
  await expect(page.getByRole('button', { name: '进入编辑', exact: true })).toHaveCount(0);
  await expect.poll(() => extractions).toBe(1);
  await expect.poll(() => uploaded).toBeGreaterThan(0);
  await expect(display.locator('.photo-display img')).toBeVisible();
  expect(await display.locator('.photo-display img').evaluate(image => [(image as HTMLImageElement).naturalWidth, (image as HTMLImageElement).naturalHeight])).toEqual([2400, 1800]);

  await page.bringToFront();
  await expect.poll(() => page.locator('ion-router-outlet').evaluate(outlet => outlet.getAnimations({ subtree: true }).some(animation => animation.playState === 'running'))).toBe(false);
  await page.getByLabel('导入背景图片').setInputFiles({ name: '竖版蓝色背景.png', mimeType: 'image/png', buffer: Buffer.from(fixtures.background, 'base64') });
  await expect(page.getByRole('button', { name: '竖版蓝色背景', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => uploaded).toBeGreaterThan(1);
  expect(extractions).toBe(1);
  const saved = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open('exhibition-ios-photo-library-v1', 1); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    const records = await new Promise<Array<{ width: number; height: number; dpi: number; image: Blob | ArrayBuffer }>>((resolve, reject) => { const request = db.transaction('backgrounds').objectStore('backgrounds').getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); db.close();
    const record = records[0], blob = new Blob([record.image], { type: 'image/jpeg' }), bytes = new Uint8Array(await blob.arrayBuffer());
    const jfif = bytes.findIndex((byte, i) => byte === 74 && bytes[i + 1] === 70 && bytes[i + 2] === 73 && bytes[i + 3] === 70 && bytes[i + 4] === 0);
    const image = new Image(); const url = URL.createObjectURL(blob); image.src = url; await new Promise(resolve => { image.onload = resolve; });
    const canvas = document.createElement('canvas'); canvas.width = 2400; canvas.height = 1800; const context = canvas.getContext('2d')!; context.drawImage(image, 0, 0); URL.revokeObjectURL(url);
    return { width: record.width, height: record.height, dpi: record.dpi, jpegDpi: [bytes[jfif + 7], bytes[jfif + 8] * 256 + bytes[jfif + 9], bytes[jfif + 10] * 256 + bytes[jfif + 11]], left: Array.from(context.getImageData(10, 900, 1, 1).data), center: Array.from(context.getImageData(1200, 900, 1, 1).data) };
  });
  expect(saved).toMatchObject({ width: 2400, height: 1800, dpi: 300, jpegDpi: [1, 300, 300], left: [255, 255, 255, 255] });
  expect(saved.center[2]).toBeGreaterThan(180);
  await expect(page.getByRole('button', { name: '打印照片', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '打印照片', exact: true }).click();
  await page.locator('ion-alert:visible button').filter({ hasText: '取消' }).click();
  expect(prints).toBe(0);
  await page.getByRole('button', { name: '打印照片', exact: true }).click();
  await page.locator('ion-alert:visible button').filter({ hasText: '确认打印' }).click();
  await expect.poll(() => prints).toBe(1);
  await expect(page.getByRole('status').filter({ hasText: '打印机报告任务完成，请检查实际出纸' })).toBeVisible();
  await expect(display.locator('button, input, ion-button, canvas')).toHaveCount(0);
  expect(displayRequests.some(request => /POST |camera\/capture|baidu|foreground|library/.test(request))).toBe(false);
  expect(displayRequests.some(request => /PhotoEditorPage|photoPipeline|backgroundLibrary/.test(request))).toBe(false);
  const photoMessages = states.map(value => { try { return JSON.parse(value); } catch { return {}; } }).filter(value => value.patch?.photo?.resourceId);
  expect(photoMessages.length).toBeGreaterThan(0);
  for (const message of photoMessages) expect(Object.keys(message.patch.photo).sort()).toEqual(['photoId', 'resourceId', 'version']);
  expect(states.join('\n')).not.toContain(fixtures.foreground);
  expect(transportErrors).toEqual([]);
  await page.screenshot({ path: `tmp/e2e/${test.info().project.name}-photo-editor-real-workflow.png` });
  await display.screenshot({ path: `tmp/e2e/${test.info().project.name}-photo-final-preview-only.png` });

  await page.bringToFront();
  await page.getByRole('button', { name: '返回拍照', exact: true }).click();
  await page.locator('ion-alert:visible button').filter({ hasText: '继续编辑' }).click();
  await expect(page.locator('ion-alert:visible')).toHaveCount(0);
  await expect(page).toHaveURL(/\/camera-edit\?/);
  expect(extractions).toBe(1);
  await page.getByRole('button', { name: '返回拍照', exact: true }).click();
  await page.locator('ion-alert:visible button').filter({ hasText: '放弃照片' }).click();
  await expect(page).toHaveURL(/\/camera\?/);
  await expect(display.locator('.camera-page[data-camera-mode="display"]')).toBeVisible();
  await page.getByRole('button', { name: '返回主页', exact: true }).click();
  await displayContext.close();
});
