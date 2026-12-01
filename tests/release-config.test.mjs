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
