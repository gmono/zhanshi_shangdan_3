import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('双端版本一致，多二进制项目明确选择展厅主程序', async () => {
  const [packageText, cargoText, configText, lockText, plistText] = await Promise.all([
    'package.json', 'src-tauri/Cargo.toml', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.lock', 'src-tauri/gen/apple/tauronic_iOS/Info.plist',
  ].map(path => readFile(new URL(`../${path}`, import.meta.url), 'utf8')));
  const version = JSON.parse(packageText).version;
  assert.equal(JSON.parse(configText).version, version);
  const packageSection = cargoText.split('[package]')[1].split('\n[')[0];
  assert.match(packageSection, /^default-run\s*=\s*"tauronic"$/m);
  assert.equal(packageSection.match(/^version\s*=\s*"([^"]+)"$/m)?.[1], version);
  const lockPackage = lockText.split('[[package]]').find(block => /^name = "tauronic"$/m.test(block));
  assert.equal(lockPackage?.match(/^version = "([^"]+)"$/m)?.[1], version);
  assert.equal(plistText.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1], version);
  assert.equal(plistText.match(/<key>CFBundleVersion<\/key>\s*<string>([^<]+)<\/string>/)?.[1], version);
});

test('Windows 必须把视频、图片与固定 WebView2 全部装进程序目录', async () => {
  const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
  const config = JSON.parse(await read('src-tauri/tauri.windows.conf.json'));
  assert.equal(config.bundle.windows.webviewInstallMode.type, 'fixedRuntime');
  assert.equal(config.bundle.windows.webviewInstallMode.path, 'tools/webview2');
  for (const path of ['tools/vips/', 'tools/ffmpeg/', 'tools/运行依赖清单.json']) {
    assert.equal(config.bundle.resources[path], path);
  }
  assert.match(await read('src-tauri/.cargo/config.toml'), /target-feature=\+crt-static/);
  assert.match(await read('.github/workflows/check.yml'), /tauri build --bundles nsis --target x86_64-pc-windows-msvc/);
  const sources = JSON.parse(await read('scripts/windows-runtime-sources.json'));
  for (const source of Object.values(sources)) {
    assert.equal(new URL(source.url).protocol, 'https:');
    assert.match(source.sha256, /^[a-f0-9]{64}$/);
    assert.ok(source.version);
  }
});

test('Windows 相机处理路径禁止回退到 PATH 或旧的外部路径', async () => {
  const camera = await readFile(new URL('../src-tauri/src/camera.rs', import.meta.url), 'utf8');
  const method = camera.split('fn ffmpeg_path(')[1].split('fn ffmpeg_command(')[0];
  const windows = method.split('#[cfg(not(target_os = "windows"))]')[0];
  assert.match(windows, /current_exe\(\)/);
  assert.match(windows, /ffmpeg\/bin\/ffmpeg\.exe/);
  assert.doesNotMatch(windows, /self\.ffmpeg|var_os\(|PathBuf::from\("ffmpeg"\)/);
});
