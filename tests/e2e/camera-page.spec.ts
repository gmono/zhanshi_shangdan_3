import { test, expect, type Browser } from '@playwright/test';

const host = process.env.E2E_SERVER_IP || '127.0.0.1';
const stage = (page: import('@playwright/test').Page) => page.locator('.map-stage[data-page="comparison"]:visible');

async function displayPage(browser: Browser) {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.goto('/?role=display');
  return { context, page };
}

test('主页拍照进入相机页并同步，Windows 只显示画面没有控制层', async ({ page, browser }) => {
  test.setTimeout(120000);
  const sentControls: Array<{ path: string; action: string; speed: number }> = [];
  await page.route(/http:\/\/.*:1422\/camera\/(focus|zoom)/, async route => {
    const body = route.request().postDataJSON() as { action: string; speed?: number };
    sentControls.push({ path: new URL(route.request().url()).pathname, action: body.action, speed: body.speed ?? 0 });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.addInitScript(ip => localStorage.setItem('exhibition-connection-v2', JSON.stringify({ ip })), host);
  const display = await displayPage(browser);
  await Promise.all([page.goto('/?role=controller'), display.page.waitForLoadState('domcontentloaded')]);
  await page.setViewportSize({ width: 1194, height: 834 });
  // 房间可能停在上一个用例的页面；先通过现有返回入口回到主页。
  if (!(await page.locator('.camera-entry').isVisible().catch(() => false))) {
    if (await page.getByRole('button', { name: '返回主页', exact: true }).isVisible().catch(() => false)) await page.getByRole('button', { name: '返回主页', exact: true }).click();
    else {
      const back = page.getByRole('region', { name: '地图操作面板' }).getByRole('button', { name: '返回', exact: true });
      if (await back.isVisible().catch(() => false)) await back.click();
    }
  }
  await expect(page.locator('.camera-entry')).toBeVisible();
  await expect(stage(page)).toBeVisible();
  await expect(stage(display.page)).toBeVisible();

  await page.locator('.camera-entry').click();
  await expect(page.locator('.camera-page[data-camera-mode="controller"]')).toBeVisible();
  await expect(display.page.locator('.camera-page[data-camera-mode="display"]')).toBeVisible();
  await expect.poll(() => page.locator('ion-router-outlet').evaluate(outlet => outlet.getAnimations({ subtree: true }).some(animation => animation.playState === 'running'))).toBe(false);
  await expect(page.locator('.camera-remote')).toBeVisible();
  await expect(page.locator('.camera-remote-console')).toBeVisible();
  await expect(page.locator('.camera-remote-pad')).toBeVisible();
  await expect(page.locator('.camera-remote-axis-arrow-x')).toBeVisible();
  await expect(page.locator('.camera-remote-axis-arrow-y')).toBeVisible();
  await expect(page.locator('.camera-remote-pad-label')).toHaveCount(4);
  await expect(page.locator('.camera-remote-axis-hints, .camera-remote-status')).toHaveCount(0);
  await expect(page.locator('.camera-remote')).not.toContainText(/预览|非镜头位置读数|上下拖动|左右拖动|最后指令/);
  await expect(page.locator('.camera-remote .camera-waiting, .camera-remote canvas')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '近焦', exact: true })).toHaveCount(0);
  const remoteBounds = await page.locator('.camera-remote').boundingBox();
  const viewport = page.viewportSize()!;
  expect(remoteBounds).not.toBeNull();
  expect(remoteBounds!.x).toBe(0);
  expect(remoteBounds!.y).toBe(0);
  expect(remoteBounds!.width).toBe(viewport.width);
  expect(remoteBounds!.height).toBe(viewport.height);
  const padBounds = await page.locator('.camera-remote-pad').boundingBox();
  expect(padBounds!.width).toBeGreaterThan(viewport.width * 0.75);
  expect(padBounds!.width / padBounds!.height).toBeGreaterThan(1.5);
  await page.screenshot({ path: `tmp/e2e/${test.info().project.name}-camera-remote-landscape.png` });
  await expect(display.page.locator('.camera-controls')).toHaveCount(0);
  await expect(display.page.locator('.camera-hud-top, .camera-hud-dock, .camera-remote')).toHaveCount(0);
  await expect(display.page.locator('.camera-page')).toContainText('相机画面');

  const pad = await page.locator('.camera-remote-pad').boundingBox();
  expect(pad).not.toBeNull();
  const centerX = pad!.x + pad!.width / 2;
  const centerY = pad!.y + pad!.height / 2;
  await page.locator('.camera-remote-pad').evaluate(element => {
    element.addEventListener('pointerdown', event => element.setAttribute('data-last-pointer', event.pointerType), { once: true });
  });
  const initialArrowLeft = await page.locator('.camera-remote-axis-arrow-x').evaluate(arrow => arrow.getBoundingClientRect().left);
  const initialArrowWidth = await page.locator('.camera-remote-axis-arrow-x').evaluate(arrow => arrow.getBoundingClientRect().width);
  await page.mouse.move(centerX, centerY);
  await page.mouse.down();
  await expect(page.locator('.camera-remote-pad')).toHaveAttribute('data-last-pointer', 'mouse');
  await page.mouse.move(centerX + 120, centerY, { steps: 6 });
  await expect(page.locator('.camera-remote-axis-arrow-x')).toHaveClass(/is-active/);
  await expect.poll(() => page.locator('.camera-remote-axis-arrow-x').evaluate(arrow => arrow.getBoundingClientRect().left)).toBeLessThan(initialArrowLeft - 10);
  await expect.poll(() => page.locator('.camera-remote-axis-arrow-x').evaluate(arrow => { const box = arrow.getBoundingClientRect(); return box.left + box.width / 2; })).toBeCloseTo(initialArrowLeft + initialArrowWidth / 2, 0);
  await expect.poll(() => page.locator('.camera-remote-axis-arrow-x').evaluate(arrow => arrow.getBoundingClientRect().width)).toBeGreaterThan(initialArrowWidth + 30);
  await expect(page.locator('.camera-remote-pad')).toHaveAttribute('data-control-action', 'in');
  await expect(page.locator('.camera-remote-pad')).toHaveAttribute('data-control-speed', /^(?:[1-9]\d?|1\d\d|2[0-5]\d)$/);
  await expect(page.locator('.camera-remote-pad')).toHaveCSS('cursor', 'grabbing');
  await expect(page.locator('.camera-remote-arc-left')).toHaveCSS('transform', /matrix/);
  await expect(page.locator('.camera-remote-arc-right')).toHaveCSS('transform', /matrix/);
  await page.screenshot({ path: `tmp/e2e/${test.info().project.name}-camera-remote-mouse-feedback.png` });
  await page.mouse.up();
  await expect.poll(() => sentControls.some(command => command.path.endsWith('/zoom') && command.action === 'in')).toBeTruthy();
  await expect.poll(() => sentControls.some(command => command.path.endsWith('/zoom') && command.action === 'stop')).toBeTruthy();
  await expect(page.locator('.camera-remote-axis-arrow-x')).toHaveClass(/is-current/);
  await expect(page.locator('.camera-remote-status')).toHaveCount(0);

  await page.mouse.move(centerX, centerY);
  await page.mouse.down();
  await page.mouse.move(centerX, centerY - 100, { steps: 6 });
  await expect(page.locator('.camera-remote-axis-arrow-y')).toHaveClass(/is-active/);
  await page.mouse.up();
  await expect.poll(() => sentControls.some(command => command.path.endsWith('/focus') && command.action === 'near')).toBeTruthy();
  await expect.poll(() => sentControls.some(command => command.path.endsWith('/focus') && command.action === 'stop')).toBeTruthy();
  expect(sentControls.filter(command => command.action !== 'stop').every(command => command.speed >= 16 && command.speed <= 255)).toBeTruthy();
  await expect(page.locator('.camera-remote-axis-arrow-y')).toHaveClass(/is-current/);
  await expect(page.locator('.camera-remote-pad')).toHaveAttribute('data-control-action', 'near');
  await expect(page.locator('.camera-remote-status')).toHaveCount(0);
  await page.getByRole('button', { name: '返回主页', exact: true }).click();
  await expect(page.locator('.camera-entry')).toBeVisible();
  await expect(stage(page)).toBeVisible();
  await expect(stage(display.page)).toBeVisible();
  await display.context.close();
});
