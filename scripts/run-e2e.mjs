// 项目内保存缓存和报告；退出时只结束本脚本启动的前端进程。
import { spawn } from 'node:child_process';
import { mkdir, access } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
const root = resolve('.');
const cache = resolve(process.env.EXHIBITION_WORK_DIR ? join(process.env.EXHIBITION_WORK_DIR, 'dotnet-e2e') : 'tmp/dotnet-e2e'); await mkdir(cache, { recursive: true });
const env = { ...process.env, DOTNET_CLI_HOME: join(cache, 'cli'), NUGET_PACKAGES: join(cache, 'packages'), DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false', DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1', TMPDIR: process.env.E2E_TMP_DIR || cache, TEMP: process.env.E2E_TMP_DIR || cache, TMP: process.env.E2E_TMP_DIR || cache, E2E_REPORT_DIR: resolve(process.env.E2E_REPORT_DIR || join(cache, 'results')), E2E_DOTNET_ORIGIN: 'http://127.0.0.1:1440' };
const extension = process.platform === 'win32' ? '.exe' : '';
env.E2E_NATIVE_BINARY = resolve(env.E2E_NATIVE_BINARY || `tmp/native-test-target/debug/exhibition-resource-test-server${extension}`);
const run = (command, args) => new Promise((accept, reject) => {
  const child = spawn(command, args, { env, stdio: 'inherit' });
  child.once('error', reject); child.once('exit', code => code === 0 ? accept() : reject(Error(`${command} 退出码 ${code}`)));
});
if (!process.env.E2E_NATIVE_BINARY) await run('cargo', ['build', '--locked', '--manifest-path', 'tests/native/Cargo.toml', '--target-dir', resolve('tmp/native-test-target')]);
if (!process.env.E2E_FRONTEND_PREBUILT) {
  // 直接用 Node 执行构建入口，避免 Windows 无 shell 启动 .cmd 时返回 EINVAL。
  await run(process.execPath, ['node_modules/typescript/bin/tsc']);
  await run(process.execPath, ['node_modules/vite/bin/vite.js', 'build']);
}
const frontend = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', '1440', '--strictPort'], { env, stdio: 'inherit' });
let closed = false;
const close = () => { if (!closed) { closed = true; frontend.kill(); } };
process.on('SIGINT', close); process.on('SIGTERM', close);
try {
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt++) {
    if (frontend.exitCode !== null) throw Error('E2E 前端启动失败');
    try { if ((await fetch(env.E2E_DOTNET_ORIGIN)).ok) { ready = true; break; } } catch { }
    await new Promise(accept => setTimeout(accept, 250));
  }
  if (!ready) throw Error('E2E 前端启动超时');
  const args = ['test', 'tests/Exhibition.E2E/Exhibition.E2E.csproj', '--artifacts-path', join(cache, 'build'), '--results-directory', env.E2E_REPORT_DIR, '--logger', 'trx;LogFileName=camera-e2e.trx'];
  // 已有本机 NuGet 包仅作为只读回退，新增包仍写入项目 tmp。
  const fallback = join(homedir(), '.nuget/packages');
  try { await access(fallback); args.push(`-p:RestoreAdditionalProjectFallbackFolders=${fallback}`); } catch { }
  // 复用已安装的驱动，避免再复制 Node 到磁盘紧张的项目目录。
  const driver = join(fallback, 'microsoft.playwright/1.55.0');
  try { await access(join(driver, '.playwright/package/cli.js')); env.PLAYWRIGHT_DRIVER_SEARCH_PATH = driver; args.push('-p:PlaywrightPlatform=none'); } catch { }
  args.push(...process.argv.slice(2));
  await run(process.env.DOTNET_BIN || 'dotnet', args);
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { close(); process.exit(process.exitCode || 0); }
