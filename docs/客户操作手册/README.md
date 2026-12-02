# 客户手册专用目录

本文目录保留中文手册正文和 Mermaid 图表源文件。最终客户成品集中放在项目根目录的 `out/客户操作手册/`，包括可独立发送的 Word、含 Mermaid 的 Markdown、PNG/SVG 示意图、带编号的实际界面截图及原始截图。图片、Word、生成清单不提交 Git。Windows 安装包和已签名 IPA 仍放 `out/` 顶层。

## 生成与核对

1. 完成并验证应用功能，执行 `pnpm build`，确保截图来自当前生产前端。
2. 在 `tmp/manual-tools/` 创建独立 `package.json`，使用 `pnpm --ignore-workspace --dir tmp/manual-tools add mermaid@11.12.2` 安装临时渲染工具，不向 App 的运行依赖添加 Mermaid。
3. 准备已有 Playwright Chromium、生产 Rust 资源测试入口、libvips 和中文 Noto 字体，执行 `pnpm manual:assets`。脚本在独立回环地址和端口运行实际界面，设备与照片资料明确用于示意，原生发现/云/打印 IPC 使用截图替身，不计入硬件验收，也不调用付费云接口。默认使用当前 Linux 验收环境路径，Chromium、vips 和动态库可通过 `E2E_CHROMIUM_EXECUTABLE`、`VIPS_BIN`、`LD_LIBRARY_PATH` 覆盖。
4. 核对流程图无裁字、截图按钮与正文一致、黄色编号指向正确、无真实密码或密钥。
5. 执行 `pnpm manual:docx`。转换器只用 Python 标准库，将所有插图嵌入 Word，客户打开 Word 不依赖图片旁挂或 Mermaid 软件。
6. 用 Word 文档读取器检查段落、表格、图片及关系完整性；图表和截图的源文件与成品放入同一手册子目录。

Mermaid 正文与 `图表源文件/*.mmd` 应同步维护。截图标注脚本需要 Pillow；临时元数据留在 `tmp/manual-tools/`。整套手册与软件版本保持一致，不使用旧安装包配新功能手册冒充完成交付。
