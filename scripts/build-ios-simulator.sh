#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
report="$root/tmp/ios-simulator-build"
mkdir -p "$report"
xcrun simctl list devices available -j > "$report/devices.json"
device=$(node --input-type=module - "$report/devices.json" <<'NODE'
import fs from 'node:fs';
const data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const runtime = process.env.IOS_TEST_RUNTIME;
if (!runtime) throw Error('必须指定固定的 iOS 模拟器运行时');
const devices = (data.devices[runtime] || []).filter(device => device.isAvailable && device.name.includes('iPad'));
const device = devices.find(device => device.state === 'Booted') || devices[0];
if (!device) throw Error('缺少指定运行时的 iPad 模拟器：' + runtime);
console.log(device.udid);
NODE
)
# 原生输入测试必须有软件键盘，避免宿主硬件键盘连接使 XCTest 无法发送文字。
defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool false
xcrun simctl boot "$device" 2>/dev/null || true
xcrun simctl bootstatus "$device" -b
xcrun simctl list runtimes -j > "$report/runtimes.json"
project="$root/src-tauri/gen/apple/tauronic.xcodeproj/project.pbxproj"
cp "$project" "$report/project.pbxproj.original"
trap 'cp "$report/project.pbxproj.original" "$project"' EXIT
# Tauri xcode-script 对模拟器只编译宿主架构。Release archive 默认会编译 arm64 与 x86_64，
# 所以仅在当前 CI checkout 固定同一架构，正式真机工程与 IPA 不作修改。
if [[ "$(uname -m)" == arm64 ]]; then architecture=arm64; target=aarch64-sim; else architecture=x86_64; target=x86_64; fi
node --input-type=module - "$project" "$architecture" <<'NODE'
import fs from 'node:fs';
const file = process.argv[2];
const source = fs.readFileSync(file, 'utf8');
if (!source.includes('SDKROOT = iphoneos;')) throw Error('未找到真机 SDK 配置，拒绝盲目修改工程');
const architecture = process.argv[3];
if (!['arm64', 'x86_64'].includes(architecture)) throw Error('不支持的模拟器架构');
if (source.split('ARCHS = "$(ARCHS_STANDARD)";').length !== 3) throw Error('工程架构配置数量不符，拒绝盲目修改');
fs.writeFileSync(file, source.replaceAll('SDKROOT = iphoneos;', 'SDKROOT = iphonesimulator;')
  .replaceAll('ARCHS = "$(ARCHS_STANDARD)";', `ARCHS = ${architecture};`));
NODE
# Xcode 的无目的端枚举可能只返回通用占位符；直接解析已启动的固定设备，
# 由 Xcode 等待并验证该设备，而不是根据一次枚举输出判断设备不可用。
xcodebuild -showBuildSettings -configuration release -sdk iphonesimulator \
  -destination "platform=iOS Simulator,id=$device" -destination-timeout 60 \
  -workspace "$root/src-tauri/gen/apple/tauronic.xcodeproj/project.xcworkspace" \
  -scheme tauronic_iOS > "$report/build-settings.txt"
if ! grep -Eq "^[[:space:]]*TARGET_DEVICE_IDENTIFIER = $device$" "$report/build-settings.txt"; then
  cat "$report/build-settings.txt"
  echo 'Xcode 未解析到固定 iPad 模拟器目的端' >&2
  exit 1
fi
if ! grep -Eq "^[[:space:]]*ARCHS = $architecture$" "$report/build-settings.txt"; then
  cat "$report/build-settings.txt"
  echo '模拟器 Release 架构与 Tauri Rust 静态库架构不一致' >&2
  exit 1
fi
if [[ "${1:-}" == --prepare-only ]]; then exit 0; fi
pnpm exec tauri ios build --ci --no-sign --target "$target" --verbose --verbose 2>&1 | tee "$report/build.log"
