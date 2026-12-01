import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

test('Windows 安装包只使用安装目录内的组件，禁止外网补装仍可运行', () => {
  test.skip(!process.env.E2E_WINDOWS_APP, '仅在真正的 Windows 安装包验收中运行');
  test.setTimeout(180_000);
  const reportDir = resolve(process.env.E2E_REPORT_DIR || 'tmp/e2e');
  const server = JSON.parse(readFileSync(join(reportDir, 'server.json'), 'utf8'));
  expect(server.windowsPid).toBeGreaterThan(0);
  expect(process.env.E2E_OFFLINE_FIREWALL_GROUP).toBeTruthy();
  const check = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', resolve('scripts/check-installed-windows-runtime.ps1'),
    '-InstallDir', dirname(process.env.E2E_WINDOWS_APP!),
    '-RootProcessId', String(server.windowsPid),
    '-FirewallGroup', process.env.E2E_OFFLINE_FIREWALL_GROUP!,
    '-ReportFile', join(reportDir, 'windows-self-contained.json'),
  ], { encoding: 'utf8', timeout: 150_000 });
  expect(check.status, `${check.stdout}\n${check.stderr}\n${check.error || ''}`).toBe(0);
  const report = JSON.parse(readFileSync(join(reportDir, 'windows-self-contained.json'), 'utf8'));
  expect(report.passed).toBe(true);
  expect(report.publicInternetBlocked).toBe(true);
  expect(report.bundledWebviewProcessesVerified).toBe(true);
  expect(report.minimalSystemPathMediaPassed).toBe(true);
  expect(report.checkedDependencyFiles).toBeGreaterThan(10);
  expect(report.mainExecutableRequiresExternalVCRuntime).toBe(false);
});
