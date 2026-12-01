# 8 寸照片 IPP 模拟测试

使用 OpenPrinting / CUPS 的 `ippeveprinter` 接收实际 IPP 请求，使用 `ippeveps` 将任务渲染为 PostScript，再由 Ghostscript 转为可查看的 PDF。此流程验证 IPP 任务和数字输出，不代表实体照片的颜色、相纸质感或实际打印机兼容性。

官方说明：https://openprinting.github.io/cups/doc/man-ippeveprinter.html

## 纸张与任务要求

本测试将 8 寸照片定义为 6×8 英寸，即 152.4×203.2 毫米；不是 8×10 英寸，也不是 A4。横版输出为 203.2×152.4 毫米，长宽比 4:3。

- IPP 媒体：`na_index-4x6-ext_6x8in`。
- `media-col.media-size`：`x-dimension=15240`、`y-dimension=20320`，单位为 0.01 毫米。
- 四边距：0。模拟器支持无边距；实体打印机是否支持必须查询能力后再决定。
- 横版：`orientation-requested=4`。
- 300 DPI：横版 2400×1800 像素，PDF 页面 576×432 pt。
- 单份、单面、彩色、高质量；`ipp-attribute-fidelity=true`，不接受悄悄替换纸张。

300 DPI 的文件尺寸只表示输出目标；低分辨率原图放大后不会增加真实细节。现有 GB28181 测试视频只有 1280×720，不能称作原生 300 DPI 的 8 寸照片。

## 启动

需安装 CUPS 的 `cups-ipp-utils`、Ghostscript、Poppler。当前测试机已经具备这些工具，未安装新包。下面命令在项目根目录执行；临时输入、输出、日志全部写入 `tmp/`。

```bash
mkdir -p tmp/ipp-photo-test/spool tmp/ipp-photo-test/output
ippeveprinter -n localhost -p 8631 \
  -P "$PWD/tools/ipp-photo-test/photo-6x8.ppd" \
  -c /sbin/ippeveps \
  -d "$PWD/tmp/ipp-photo-test/spool" \
  -k -v 'Photo 8 inch'
```

模拟器地址为 `ipp://localhost:8631/ipp/print`。当前以 localhost 自测，没有完成 iPad 到模拟器的网络联调。以后从 iPad 连接时，应改用可访问的主机名或局域网地址，并核对模拟器公布的 `printer-uri-supported`。

不要同时使用 `-P` 与 `-f`、`-s`：当前 CUPS 2.4.2 将它们视为互斥模式。不要使用未转成 URI 的目录路径作为 `-D` 参数：此版本会丢弃渲染输出，但任务仍可能报告完成。本测试不传 `-D`，让 `.prn` 输出直接写入 spool，并另外检查文件确实存在且可解析。

## 读取能力与提交

```bash
ipptool -T 5 -tv ipp://localhost:8631/ipp/print \
  /usr/share/cups/ipptool/get-printer-attributes.test

ipptool -T 10 -tv \
  -d filetype=application/pdf -d jobname=Photo8-PDF \
  -f tmp/ipp-photo-test/photo-8inch-landscape.pdf \
  ipp://localhost:8631/ipp/print tools/ipp-photo-test/print-photo-8inch.test

ipptool -T 5 -tv ipp://localhost:8631/ipp/print \
  tools/ipp-photo-test/reject-a4.test
```

`photo-8inch-landscape.pdf` 应为一页 576×432 pt 的最终照片，不能将编辑页截图或操作栏打印进去。本次测试输入在 `tmp/ipp-photo-test/`，不提交照片资产。

测试先 `Validate-Job`，再 `Print-Job`，最后轮询 `Get-Job-Attributes`，要求 `job-state=9`。第三个测试要求 A4 被拒绝。提交成功、任务完成、输出构图正确应分开检查。

## 查看数字打印结果

首次启动后的 PDF 任务输出通常为 `spool/1-photo8-pdf.prn`；请以日志中的实际文件名为准。

```bash
gs -q -dBATCH -dNOPAUSE -dSAFER -sDEVICE=pdfwrite \
  -dAutoRotatePages=/None \
  -sOutputFile=tmp/ipp-photo-test/output/pdf-job-printed.pdf \
  tmp/ipp-photo-test/spool/1-photo8-pdf.prn
pdfinfo tmp/ipp-photo-test/output/pdf-job-printed.pdf
pdftoppm -f 1 -singlefile -r 300 -png \
  tmp/ipp-photo-test/output/pdf-job-printed.pdf \
  tmp/ipp-photo-test/output/pdf-job-printed
```

## 已完成的实测

- CUPS 2.4.2 的模拟器公布：仅 6×8 英寸、四边距为 0、300 DPI，支持 PDF/JPEG。
- PDF：属性校验、提交、轮询完成全部通过；生成一页 576×432 pt PDF；300 DPI 渲染为 2400×1800 像素，肉眼检查横版构图完整。
- JPEG：协议步骤同样通过，但 `ippeveps` 输出为 432×576 pt 竖版，并裁切横向内容。因此不能将 JPEG 的协议成功当作效果验收通过。当前测试环境优先用页面尺寸固定的 PDF；正式客户端仍应根据目标打印机支持格式选择，不能假定所有 IPP 打印机都接收 PDF。
- A4：返回 `client-error-attributes-or-values-not-supported`，符合要求。
- 当前结果来自独立 `ipptool` 客户端，尚未接入应用的 iOS 打印按钮。
- 不验证实体出纸、实际色彩、耗材、机械无边距误差、原生 iOS 打印调用，也没有执行真实打印任务。
