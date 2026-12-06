import { test, expect } from '@playwright/test';

test('设置页打印机可搜索、选择、测试后明确保存，修改后撤销保存资格', async ({ page }) => {
  await page.setViewportSize({ width: 1194, height: 834 });
  await page.addInitScript(() => {
    const record = { searched: 0, tested: 0, saved: 0 };
    Object.assign(window, { isTauri: true, __TAURI_OS_PLUGIN_INTERNALS__: { os_type: 'ios' }, __printerTestRecord: record, __TAURI_INTERNALS__: {
      invoke: async (command: string, args?: { config: { name: string; uri: string }; testToken: string }) => {
        if (command === 'printer_get_config') return null;
        if (command === 'printer_discover') { record.searched++; return [{ name: '大厅照片打印机', uri: 'ipp://photo-test.local:631/ipp/print', model: '照片打印机', location: '大厅' }]; }
        if (command === 'printer_test_connection') { record.tested++; return { testToken: 'printer-test-token', expiresInMs: 120000, capabilities: { name: args!.config.name, state: '空闲', acceptingJobs: true, formats: ['application/pdf', 'image/jpeg'], media: ['na_index-4x6-ext_6x8in'] } }; }
        if (command === 'printer_save_config') { if (args!.testToken !== 'printer-test-token') throw Error('测试凭据无效'); record.saved++; return args!.config; }
        if (command === 'baidu_cloud_get_config') return { configured: false, appId: '', hasApiKey: false, hasSecretKey: false };
        throw Error('本用例不允许执行：' + command);
      },
    } });
  });
  await page.goto('/settings?role=controller');
  await expect(page.locator('.settings-tabs ion-segment-button')).toHaveCount(4);
  await expect(page.locator('.printer-settings')).toHaveCount(0);
  await page.locator('ion-segment-button[value="printer"]').click();
  const settings = page.getByRole('region', { name: '打印机设置' });
  await expect(settings.getByRole('textbox', { name: '打印机地址', exact: true })).toBeVisible();
  await settings.getByRole('button', { name: '搜索打印机', exact: true }).click();
  const modal = page.locator('ion-modal:visible');
  await modal.getByRole('button', { name: /大厅照片打印机/ }).click();
  await expect(settings.locator('ion-input[label="打印机地址"] input')).toHaveValue('ipp://photo-test.local:631/ipp/print');
  await expect(settings.getByRole('button', { name: '保存打印机', exact: true })).toBeDisabled();
  expect(await page.evaluate(() => (window as unknown as { __printerTestRecord: { saved: number } }).__printerTestRecord.saved)).toBe(0);
  await settings.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(settings).toContainText('连接成功');
  await settings.locator('ion-input[label="打印机名称"] input').fill('大厅照片打印机 2');
  await expect(settings.getByRole('button', { name: '保存打印机', exact: true })).toBeDisabled();
  await settings.getByRole('button', { name: '测试连接', exact: true }).click();
  await settings.getByRole('button', { name: '保存打印机', exact: true }).click();
  await expect(settings).toContainText('打印机已保存');
  expect(await page.evaluate(() => (window as unknown as { __printerTestRecord: { searched: number; tested: number; saved: number } }).__printerTestRecord)).toEqual({ searched: 1, tested: 2, saved: 1 });
  await page.screenshot({ path: `tmp/e2e/${test.info().project.name}-printer-settings.png` });
  await page.locator('ion-segment-button[value="connection"]').click();
  await expect(settings).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Windows 地址', exact: true })).toBeVisible();
});
