import { expect, test } from '@playwright/test';

test('摄像头配置必须先测试成功再由保存按钮提交', async ({ page }) => {
  let enabled = false;
  let revision = 0;
  let testCalls = 0;
  let saveCalls = 0;
  await page.route('http://127.0.0.1:1422/camera/config', async route => {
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
  await page.route('http://127.0.0.1:1422/camera/test-connection', async route => {
    testCalls += 1;
    const body = JSON.parse(route.request().postData() || '{}') as { config?: { address?: string }; revision?: number };
    expect(body.config?.address).toBe('192.168.1.50');
    expect(body.revision).toBe(0);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, testToken: 'camera-test-token', expiresInMs: 120000, message: '测试连接成功，尚未保存。' }) });
  });
  await page.goto('/?role=controller');
  await page.getByRole('button', { name: '连接 Windows 大屏', exact: true }).click();
  await page.getByRole('textbox', { name: 'Windows 地址', exact: true }).fill('127.0.0.1');
  await page.getByRole('button', { name: '保存连接', exact: true }).click();
  await page.locator('ion-segment-button[value="camera"]').click();
  await expect(page.getByRole('region', { name: '摄像头设置' })).toBeVisible();
  const settings = page.getByRole('region', { name: '摄像头设置' });
  await settings.locator('ion-select').filter({ hasText: '接入方式' }).click();
  await page.getByRole('radio', { name: 'GB28181', exact: true }).click();
  await expect(page.locator('ion-popover')).not.toBeVisible();
  await settings.getByRole('textbox', { name: '摄像头地址', exact: true }).fill('192.168.1.50');
  await settings.getByRole('spinbutton', { name: 'SIP 端口', exact: true }).fill('5060');
  await settings.getByRole('textbox', { name: 'GB28181 密码', exact: true }).fill('12345678');
  await expect(settings.getByRole('textbox', { name: '摄像头地址', exact: true })).toHaveValue('192.168.1.50');
  await expect(settings.getByRole('textbox', { name: 'GB28181 密码', exact: true })).toHaveValue('12345678');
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
