import {rpcRoute} from '../helpers/rpc';
import { expect, test } from '@playwright/test';

test('摄像头配置必须先测试成功再由保存按钮提交', async ({ page }) => {
  let enabled = false;
  let revision = 0;
  let testCalls = 0;
  let saveCalls = 0;
  await rpcRoute(page, 'camera.config.read', async route => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        enabled, revision,
        config: { address: enabled ? '192.168.1.50' : '', sipPort: 5060, deviceId: '34020000001320000001', channelId: '34020000001320000001', password: '' },
        hasPassword: enabled,
        platform: { id: '34020000002000000001', domain: '3402000000', sipPort: 5060 },
      }) });
      return;
    }
    const body = JSON.parse(route.request().postData() || '{}') as { config?: { address?: string }; testToken?: string };
    expect(body.config?.address).toBe('192.168.1.50');
    expect(body.testToken).toBe('camera-test-token');
    saveCalls += 1; enabled = true; revision += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, message: '摄像头配置已保存并启用' }) });
  });
  await rpcRoute(page, 'camera.config.save', async route => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        enabled, revision,
        config: { address: enabled ? '192.168.1.50' : '', sipPort: 5060, deviceId: '34020000001320000001', channelId: '34020000001320000001', password: '' },
        hasPassword: enabled,
        platform: { id: '34020000002000000001', domain: '3402000000', sipPort: 5060 },
      }) });
      return;
    }
    const body = JSON.parse(route.request().postData() || '{}') as { config?: { address?: string }; testToken?: string };
    expect(body.config?.address).toBe('192.168.1.50');
    expect(body.testToken).toBe('camera-test-token');
    saveCalls += 1; enabled = true; revision += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, message: '摄像头配置已保存并启用' }) });
  });
  await rpcRoute(page, 'camera.config.test', async route => {
    testCalls += 1;
    const body = JSON.parse(route.request().postData() || '{}') as { config?: { address?: string }; revision?: number };
    expect(body.config?.address).toBe('192.168.1.50');
    expect(body.revision).toBe(0);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, testToken: 'camera-test-token', expiresInMs: 120000, message: '测试连接成功，尚未保存。' }) });
  });
  await rpcRoute(page, 'camera.devices', route => route.fulfill({ json: { devices: [{ protocol: 'gb28181', name: '大厅摄像头', address: '192.168.1.50', sipPort: 5060, deviceId: '34020000001320000001', channelId: '34020000001320000001', registered: true }] } }));
  await page.goto('/?role=controller');
  await page.getByRole('button', { name: '连接 Windows 大屏', exact: true }).click();
  await page.getByRole('textbox', { name: 'Windows 地址', exact: true }).fill('127.0.0.1');
  await page.getByRole('button', { name: '保存连接', exact: true }).click();
  await page.locator('ion-segment-button[value="camera"]').click();
  await expect(page.getByRole('region', { name: '摄像头设置' })).toBeVisible();
  const settings = page.getByRole('region', { name: '摄像头设置' });
  await expect(settings.locator('ion-select[label="接入方式"]')).toHaveCount(0);
  await settings.getByRole('button', { name: '搜索摄像头', exact: true }).click();
  await page.getByText('大厅摄像头', { exact: true }).click();
  await expect(page.locator('ion-modal:visible')).toHaveCount(0);
  await settings.getByRole('textbox', { name: '摄像头地址', exact: true }).fill('192.168.1.50');
  await settings.getByText('高级设置', { exact: true }).click();
  await settings.getByRole('spinbutton', { name: 'SIP 端口', exact: true }).fill('5060');
  await settings.getByLabel('密码', { exact: true }).fill('12345678');
  await expect(settings.getByRole('textbox', { name: '摄像头地址', exact: true })).toHaveValue('192.168.1.50');
  await expect(settings.getByLabel('密码', { exact: true })).toHaveValue('12345678');
  const save = settings.getByRole('button', { name: '保存摄像头配置', exact: true });
  await expect(save).toBeDisabled();
  await settings.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(settings).toContainText('连接成功');
  await expect(save).toBeEnabled();
  await save.click();
  await expect(settings).toContainText('已保存');
  expect(testCalls).toBe(1);
  expect(saveCalls).toBe(1);
});

for (const [width, height] of [[1194, 834], [1024, 768]]) test(`摄像头精简搜索自动填写参数并保留高级草稿 ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height });
  let config = { protocol: 'onvif', address: '', sipPort: 5060, deviceId: '', channelId: '', password: '', onvifPort: 80, onvifTls: false, servicePath: '/onvif/device_service', username: '', profileToken: '' };
  let saves = 0, tests = 0;
  await page.addInitScript(() => localStorage.setItem('exhibition-connection-v2', JSON.stringify({ ip: '127.0.0.1' })));
  await rpcRoute(page, 'camera.config.read', async route => {
    if (route.request().method() === 'POST') {
      expect(route.request().postDataJSON().testToken).toBe('explicit-camera-grant');
      config = { ...route.request().postDataJSON().config, password: '' }; saves++;
    }
    await route.fulfill({ json: { enabled: saves > 0, revision: saves, config, hasPassword: saves > 0, platform: { id: '34020000002000000001', domain: '3402000000', sipPort: 5060 } } });
  });
  await rpcRoute(page, 'camera.config.save', async route => {
    if (route.request().method() === 'POST') {
      expect(route.request().postDataJSON().testToken).toBe('explicit-camera-grant');
      config = { ...route.request().postDataJSON().config, password: '' }; saves++;
    }
    await route.fulfill({ json: { enabled: saves > 0, revision: saves, config, hasPassword: saves > 0, platform: { id: '34020000002000000001', domain: '3402000000', sipPort: 5060 } } });
  });
  await rpcRoute(page, 'camera.devices', route => route.fulfill({ json: { devices: [
    { protocol: 'onvif', name: '大厅摄像头', address: '192.168.1.50', onvifPort: 8899, servicePath: '/onvif/hall', onvifTls: false, registered: false },
    { protocol: 'onvif', name: '前门摄像头', address: '192.168.1.51', onvifPort: 80, servicePath: '/onvif/device_service', registered: false },
  ] } }));
  await rpcRoute(page, 'camera.config.test', async route => {
    const body = route.request().postDataJSON(); tests++;
    expect(body.config).toMatchObject({ protocol: 'onvif', address: '192.168.1.50', onvifPort: 8899, servicePath: '/onvif/hall', username: 'operator', password: 'camera-password' });
    await route.fulfill({ json: { testToken: 'explicit-camera-grant', expiresInMs: 120000, profiles: [{ token: 'main', name: '主码流' }, { token: 'sub', name: '子码流' }] } });
  });
  await page.goto('/settings?role=controller');
  await expect(page.locator('ion-segment-button[value="baidu"]')).toHaveText('云服务配置');
  await page.locator('ion-segment-button[value="camera"]').click();
  const settings = page.getByRole('region', { name: '摄像头设置' });
  await expect(settings.locator('ion-select[label="接入方式"]')).toHaveCount(0);
  await expect(settings.getByRole('spinbutton', { name: '服务端口', exact: true })).not.toBeVisible();
  await expect(settings.locator('ion-select[label="视频通道"]')).not.toBeVisible();
  await expect(settings.locator('ion-item').filter({ has: page.locator('ion-input[label="摄像头地址"]') }).getByRole('button', { name: '搜索摄像头', exact: true })).toBeVisible();
  await settings.getByRole('button', { name: '搜索摄像头', exact: true }).click();
  await page.getByText('大厅摄像头', { exact: true }).click();
  await expect(page.locator('ion-modal:visible')).toHaveCount(0);
  await expect(settings.getByRole('textbox', { name: '摄像头地址', exact: true })).toHaveValue('192.168.1.50');
  await settings.getByRole('textbox', { name: '用户名', exact: true }).fill('operator');
  await settings.getByLabel('密码', { exact: true }).fill('camera-password');
  await settings.getByText('高级设置', { exact: true }).click();
  await expect(settings.getByRole('spinbutton', { name: '服务端口', exact: true })).toHaveValue('8899');
  await expect(settings.getByRole('textbox', { name: '服务路径', exact: true })).toHaveValue('/onvif/hall');
  await settings.getByText('高级设置', { exact: true }).click();
  const save = settings.getByRole('button', { name: '保存摄像头配置', exact: true });
  await expect(save).toBeDisabled();
  await settings.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(settings.getByText('连接成功', { exact: true })).toBeVisible();
  await settings.locator('ion-select[label="视频通道"]').click();
  await page.getByRole('radio', { name: '子码流', exact: true }).click();
  await expect(page.locator('ion-popover:visible')).toHaveCount(0);
  await expect(save).toBeDisabled();
  await settings.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(save).toBeEnabled();
  await settings.getByText('高级设置', { exact: true }).click();
  await settings.getByText('高级设置', { exact: true }).click();
  await expect(save).toBeEnabled();
  expect(saves).toBe(0);
  for (const name of ['搜索摄像头', '测试连接', '保存摄像头配置']) {
    const button = settings.getByRole('button', { name, exact: true });
    await expect(button).toBeInViewport();
    const box = (await button.boundingBox())!; expect(box.height).toBeGreaterThanOrEqual(44); expect(box.y + box.height).toBeLessThanOrEqual(height);
  }
  await save.click();
  await expect(settings.getByText('已保存', { exact: true })).toBeVisible();
  expect(saves).toBe(1); expect(tests).toBe(2); expect(config.profileToken).toBe('sub');
});
