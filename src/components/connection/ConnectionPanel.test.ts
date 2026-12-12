// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { createElement, type ChangeEvent, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { ConnectionPanel } from './ConnectionPanel';
import type { DiscoveredDisplay } from '../../sync/useSync';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: () => true }));
vi.mock('./CameraSettings', () => ({ CameraSettings: () => null }));
vi.mock('./BaiduCloudSettings', () => ({ BaiduCloudSettings: () => null }));
vi.mock('./PrinterSettings', () => ({ PrinterSettings: () => null }));
vi.mock('@ionic/react', () => {
  const container = ({ children }: { children: ReactNode }) => createElement('div', {}, children);
  return {
    IonButton: ({ children, onClick, disabled, type }: { children: ReactNode; onClick?: () => void; disabled?: boolean; type?: 'button' | 'submit' }) => createElement('button', { onClick, disabled, type: type || 'button' }, children),
    IonInput: ({ label, value, onIonInput }: { label: string; value: string; onIonInput: (event: { detail: { value: string } }) => void }) => createElement('input', { 'aria-label': label, value, onChange: (event: ChangeEvent<HTMLInputElement>) => onIonInput({ detail: { value: event.target.value } }) }),
    IonModal: ({ isOpen, children }: { isOpen: boolean; children: ReactNode }) => isOpen ? createElement('div', { role: 'dialog' }, children) : null,
    IonItem: ({ button, onClick, children }: { button?: boolean; onClick?: () => void; children: ReactNode }) => button ? createElement('button', { onClick }, children) : createElement('div', {}, children),
    IonBackButton: () => null, IonIcon: () => null,
    IonButtons: container, IonContent: container, IonHeader: container, IonLabel: container, IonList: container, IonPage: container, IonSegment: container, IonSegmentButton: container, IonTitle: container, IonToolbar: container,
    useIonViewWillLeave: () => undefined,
  };
});
beforeEach(() => { vi.mocked(invoke).mockReset(); });
afterEach(cleanup);
const props = { value: { ip: '' }, onSave: vi.fn(), status: '等待连接 Windows', displays: 0, error: '', homePath: '/', rpc: vi.fn() };

it('大屏搜索失败显示真实错误，不能误报为没有发现设备', async () => {
  vi.mocked(invoke).mockRejectedValue('局域网访问被拒绝');
  render(createElement(ConnectionPanel, props));
  fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('局域网访问被拒绝');
  expect(screen.queryByText('没有发现 Windows 大屏')).not.toBeInTheDocument();
});

it('关闭搜索再打开后，旧搜索的设备不能覆盖新一轮结果', async () => {
  const completions: Array<(value: DiscoveredDisplay[]) => void> = [];
  vi.mocked(invoke).mockImplementation(() => new Promise(resolve => completions.push(resolve as (value: DiscoveredDisplay[]) => void)));
  render(createElement(ConnectionPanel, props));
  fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  await act(async () => completions[0]([{ name: '旧大屏', ip: '192.168.1.10' }]));
  expect(screen.queryByText('旧大屏')).not.toBeInTheDocument();
  expect(screen.getByText('正在搜索局域网设备…')).toBeInTheDocument();
  await act(async () => completions[1]([{ name: '新大屏', ip: '192.168.1.20' }]));
  expect(screen.getByText('新大屏')).toBeInTheDocument();
  expect(screen.queryByText('旧大屏')).not.toBeInTheDocument();
});

it('重新搜索先清空上一轮设备，选择只填写地址', async () => {
  const save = vi.fn();
  vi.mocked(invoke).mockResolvedValueOnce([{ name: '一号大屏', ip: '192.168.1.10' }]).mockResolvedValueOnce([{ name: '二号大屏', ip: '192.168.1.20' }]);
  render(createElement(ConnectionPanel, { ...props, onSave: save }));
  fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  fireEvent.click(await screen.findByRole('button', { name: /一号大屏/ }));
  expect(screen.getByRole('textbox', { name: 'Windows 地址' })).toHaveValue('192.168.1.10');
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  expect(screen.queryByText('一号大屏')).not.toBeInTheDocument();
  expect(await screen.findByText('二号大屏')).toBeInTheDocument();
});
