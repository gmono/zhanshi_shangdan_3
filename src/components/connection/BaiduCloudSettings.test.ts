// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { createElement, type ReactNode, type ChangeEvent } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BaiduCloudSettings } from './BaiduCloudSettings';
import { emptyBaiduSummary, type BaiduCloudApi, type BaiduCloudConfig, type BaiduCloudTest } from './baiduCloudConfig';

vi.mock('@ionic/react', () => ({
  IonButton: ({ children, onClick, disabled, type }: { children: ReactNode; onClick?: () => void; disabled?: boolean; type?: 'button' }) => createElement('button', { onClick, disabled, type }, children),
  IonInput: ({ label, value, type, disabled, placeholder, onIonInput }: { label: string; value: string; type: string; disabled: boolean; placeholder?: string; onIonInput: (event: { detail: { value: string } }) => void }) => createElement('input', { 'aria-label': label, value, type, disabled, placeholder, onChange: (event: ChangeEvent<HTMLInputElement>) => onIonInput({ detail: { value: event.target.value } }) }),
  IonIcon: () => null,
  IonItem: ({ children }: { children: ReactNode }) => createElement('div', {}, children),
  IonLabel: ({ children }: { children: ReactNode }) => createElement('span', {}, children),
  IonList: ({ children }: { children: ReactNode }) => createElement('div', {}, children),
  useIonViewWillEnter: () => undefined,
  useIonViewWillLeave: () => undefined,
}));
afterEach(() => { cleanup(); localStorage.clear(); });
const config: BaiduCloudConfig = { version: 1, provider: 'baidu', appId: '123456789', apiKey: 'test-api-key', secretKey: 'test-secret-key' };
function api(): BaiduCloudApi {
  return {
    load: vi.fn().mockResolvedValue(emptyBaiduSummary),
    test: vi.fn().mockResolvedValue({ testToken: 'one-use-test-token', expiresInMs: 120000 }),
    save: vi.fn().mockResolvedValue({ configured: true, appId: config.appId, hasApiKey: true, hasSecretKey: true }),
  };
}
async function importJson(text: string) {
  const file = new File([text], 'baidu-cloud.json', { type: 'application/json' });
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(text) });
  fireEvent.change(screen.getByLabelText('选择云服务 JSON 配置文件'), { target: { files: [file] } });
  await screen.findByText('已导入，待保存');
}

describe('百度云配置表单', () => {
  it('导入只填写表单，测试通过后才可保存，保存后清除明文密钥', async () => {
    const backend = api(); render(createElement(BaiduCloudSettings, { api: backend }));
    await waitFor(() => expect(screen.getByRole('button', { name: '测试连接' })).not.toBeDisabled());
    await importJson(JSON.stringify(config));
    expect(screen.getByLabelText('App ID')).toHaveValue(config.appId);
    expect(screen.getByLabelText('API Key')).toHaveAttribute('type', 'password');
    expect(backend.test).not.toHaveBeenCalled(); expect(backend.save).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    await screen.findByText('鉴权成功');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByText('已保存');
    expect(backend.save).toHaveBeenCalledWith(config, 'one-use-test-token');
    expect(screen.getByLabelText('API Key')).toHaveValue('');
    expect(screen.getByLabelText('Secret Key')).toHaveValue('');
    expect(localStorage.length).toBe(0);
  });
  it('修改字段后撤销测试凭据，旧测试响应不能重新启用保存', async () => {
    const backend = api(); let finish: (value: BaiduCloudTest) => void = () => undefined;
    backend.test = vi.fn().mockImplementation(() => new Promise<BaiduCloudTest>(resolve => { finish = resolve; }));
    render(createElement(BaiduCloudSettings, { api: backend }));
    await waitFor(() => expect(screen.getByRole('button', { name: '测试连接' })).not.toBeDisabled());
    await importJson(JSON.stringify(config));
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    fireEvent.change(screen.getByLabelText('App ID'), { target: { value: '999' } });
    await act(async () => { finish({ testToken: 'stale-token', expiresInMs: 120000 }); });
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    expect(screen.queryByText('鉴权成功')).not.toBeInTheDocument();
    expect(backend.save).not.toHaveBeenCalled();
  });
});
