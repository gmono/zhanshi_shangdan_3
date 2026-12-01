# Windows 自包含交付

## 不可变更的交付要求

Windows x64 安装包必须包含全部非系统运行组件，并安装在程序目录内。客户不需要安装 FFmpeg、libvips、WebView2、VC++ 运行库、Node.js、Python、Rust 或配置 PATH；安装和首次启动不允许临时联网补齐组件。不把开发机、CI 或系统已装的软件当成成品依赖。

- `tauronic.exe`：MSVC CRT 静态链接，配置位于 `src-tauri/.cargo/config.toml`；Windows 构建必须显式选择 `x86_64-pc-windows-msvc`，将主目标与过程宏宿主构建分开。
- `tools/ffmpeg/`：完整 FFmpeg LGPL 构建，包括程序、DLL、许可证及构建说明。Windows 相机解码与 JPEG 编码仅按当前 EXE 所在目录寻找 `tools/ffmpeg/bin/ffmpeg.exe`，忽略旧配置内的外部路径，不查找系统 PATH，后台启动不弹出控制台。
- `tools/vips/`：保留官方包中的处理器、DLL、模块和数据文件。Windows 正式程序忽略 `EXHIBITION_VIPS` 外部覆盖，只读取自身资源目录。
- `tools/webview2/`：Microsoft 固定 WebView2 运行时，使用 Tauri `fixedRuntime`，不采用联网引导、不安装到全局、不借用机器已有版本。安装时只对该运行时目录授予沙盒所需读取和执行权限。
- `tools/运行依赖清单.json`：每个运行依赖文件的相对路径、大小与 SHA-256；生成清单及二进制只存在于忽略的构建目录及成品，不提交 Git。

照片背景库、地图原图和凭据属于用户数据，不是程序依赖。地图原图仍由用户按既定目录提供，不能用演示图替代；此规则不改变已有地图自动发现、巨图显示、缓存和手势。

## 构建

CI 构建阶段可以获取明确的依赖来源，但客户安装及运行阶段不能下载依赖：

```powershell
./scripts/prepare-vips.ps1
./scripts/prepare-windows-runtime.ps1
pnpm tauri build --bundles nsis --target x86_64-pc-windows-msvc
```

FFmpeg 与 WebView2 的具体 URL、版本和 SHA-256 固定在 `scripts/windows-runtime-sources.json`。下载不允许跳过哈希校验，WebView2 主程序还需通过 Microsoft 代码签名校验。任何组件不完整、校验失败或最小系统 PATH 下不能启动，都必须终止构建，不能发布降级的联网安装包。

## 自包含验收

`scripts/test-windows-native.ps1` 对实际 NSIS 安装包执行：

1. 为该安装包配置仅阻断公网的出站防火墙规则，再安装到带中文和空格的独立目录；不影响其他程序的网络或系统防火墙全局设置。
2. 检查安装后程序、FFmpeg、ffprobe、libvips、固定 WebView2 均存在，并继续阻断这些程序的公网出站。localhost 和局域网保留供展厅同步及相机使用。
3. 从真实安装目录启动应用，仅给应用进程保留 Windows 系统目录 PATH，并故意设置无效的外部图片处理器路径，防止偷偷借用开发机组件。开发用的 Node/Playwright 不计入客户运行环境。
4. 对照随包清单逐个核对文件、字节数和 SHA-256；用随包 FFmpeg 实际生成 2400×1800 JPEG，再用随包 ffprobe 读回；验证随包 libvips 能独立启动。另直接解析已安装主程序的 PE 导入表，拒绝外部 VC++ 运行库依赖，不能因为测试机装有 VC++ 就判通过。
5. 通过真实 Windows 进程父子关系找到该应用的 WebView2，强制检查其可执行文件位于安装目录 `tools/webview2/`，不能因为 CI 系统有全局 WebView2 就判通过。
6. 同时执行现有控制端、地图原图与同步回归；结束后仅移除本次验收新增的外网隔离规则。

结果位于 `tmp/e2e/windows-self-contained.json`，由 `windows-native-e2e` 和独立的 `windows-self-contained` CI 证据归档。该方法验证自包含安装与运行，不代表客户 Windows 触屏、真实 GB28181 摄像头或 iPad/实体打印机已经验收。源码中加入检查、Linux 构建成功或浏览器通过，均不能代替实际 Windows 安装包检查通过。

新版本必须与签名 IPA 对应同一提交，完成签名验证后再执行 `pnpm artifacts:collect`。旧版本保留到替代品完成验证，不能用旧包冒充当前源码。
