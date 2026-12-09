# 客户手册专用目录

本文目录保留中文手册正文和 Mermaid 图表源文件。最终客户成品集中放在项目根目录的 `out/客户操作手册/`，包括 Word、Markdown、PNG/SVG 图表、带编号的界面截图及原始截图。客户 Markdown 不含流程图源码；可编辑图表另存「图表源文件」。图片、Word、生成清单不提交 Git。Windows 安装包和已签名 IPA 仍放 `out/` 顶层。

## 生成与核对

- 客户正文、阅读说明、图注和图内文字只写操作步骤、设备与耗材要求、必要后果及故障处理；禁止作者或 AI 自述、开发过程、实现原理、改版说明、能力辩解及重复介绍。
- Mermaid、截图替身、生成工具与测试验收记录只留在开发文档，不写入客户阅读说明或正文。示例地址集中说明一次；保留影响选型、联网、照片丢失和重复打印的必要信息。

1. 完成并验证应用功能，执行 `pnpm build`，确保截图来自当前生产前端。
2. 在 `tmp/manual-tools/` 创建独立 `package.json`，使用 `pnpm --ignore-workspace --dir tmp/manual-tools add mermaid@11.12.2` 安装临时渲染工具，不向 App 的运行依赖添加 Mermaid。
3. 准备已有 Playwright Chromium、生产 Rust 资源测试入口、libvips 和中文 Noto 字体，复用项目内 `.venv`（标注需 Pillow），执行 `TMPDIR="$PWD/tmp" node scripts/capture-customer-manual.mjs`，成功后执行 `.venv/bin/python scripts/annotate-customer-manual.py`。脚本在独立回环地址和端口运行实际界面，设备与照片资料明确用于示意，摄像头 HTTP 与原生发现/云/打印 IPC 使用截图替身，不计入硬件验收，也不调用付费云接口。摄像头插图覆盖当前 ONVIF 表单、多个设备搜索列表、选择通道及重新测试后保存；取流状态为明确的操作示意。默认使用当前 Linux 验收环境路径，Chromium、vips 和动态库可通过 `E2E_CHROMIUM_EXECUTABLE`、`VIPS_BIN`、`LD_LIBRARY_PATH` 覆盖。
4. 核对流程图无裁字、截图按钮与正文一致、黄色编号指向正确、无真实密码或密钥。
5. 执行 `.venv/bin/python scripts/build-customer-manual.py`。转换器只用 Python 标准库，将所有插图嵌入 Word；客户 Markdown 只保留图表图片，不输出流程图源码。
6. 用 Word 文档读取器检查段落、表格、图片及关系完整性；图表和截图的源文件与成品放入同一手册子目录。

Mermaid 正文与 `图表源文件/*.mmd` 应同步维护。截图标注脚本需要 Pillow；临时元数据留在 `tmp/manual-tools/`。整套手册与软件版本保持一致，不使用旧安装包配新功能手册冒充完成交付。

2026-12-06 修订将旧手册“全部摄像头需先完成 GB28181 注册”的错误改为两条路径：ONVIF 主动发现无需平台注册，GB28181 保留注册目录。第 4 节提供兼容条件、首次准备、选择通道、独立镜头控制能力、手动接入、真实错误排查和交接检查。当前手册适用于支持 ONVIF 的修复代码；更新文档不等于已更新、签名或重新归档双端成品。

2026-12-07 按界面精简要求同步手册：地址旁直接「搜索」，去除「接入方式」选择器，由搜索结果识别协议，技术字段收进「高级设置」；「百度云」页签改为「云服务配置」。首次手动地址为 ONVIF，GB28181 新设备从注册目录选择，已有配置继续保留。截图和 Word 应与这一布局一起生成，不使用旧选择器步骤。
