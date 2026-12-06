#!/usr/bin/env python3
"""使用 Python 标准库将中文客户手册生成可编辑的 Word 文档，无需额外转换软件。"""
import argparse
import datetime as dt
import json
import re
import struct
import shutil
import hashlib
from pathlib import Path
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'


def runs(value):
    result = []
    for piece in re.split(r'(\*\*[^*]+\*\*|`[^`]+`)', value):
        if not piece:
            continue
        properties = ''
        if piece.startswith('**') and piece.endswith('**'):
            properties = '<w:rPr><w:b/></w:rPr>'
            piece = piece[2:-2]
        elif piece.startswith('`') and piece.endswith('`'):
            properties = '<w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="20"/></w:rPr>'
            piece = piece[1:-1]
        result.append(f'<w:r>{properties}<w:t xml:space="preserve">{escape(piece)}</w:t></w:r>')
    return ''.join(result)


def paragraph(value, style='Normal', extra=''):
    return f'<w:p><w:pPr><w:pStyle w:val="{style}"/>{extra}</w:pPr>{runs(value)}</w:p>'


def table(lines):
    rows = []
    for index, line in enumerate(lines):
        if re.fullmatch(r'[| :\-]+', line):
            continue
        cells = line.strip().strip('|').split('|')
        cells_xml = []
        for cell in cells:
            shade = '<w:shd w:fill="E8EBED"/>' if not rows else ''
            cells_xml.append(f'<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/>{shade}</w:tcPr>{paragraph(cell.strip(), "TableText")}</w:tc>')
        header = '<w:tblHeader/>' if not rows else ''
        rows.append(f'<w:tr><w:trPr>{header}<w:cantSplit/></w:trPr>{"".join(cells_xml)}</w:tr>')
    borders = ''.join(f'<w:{edge} w:val="single" w:sz="4" w:color="C7CDD1"/>' for edge in ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'])
    columns = len(lines[0].strip().strip('|').split('|'))
    grid = '<w:tblGrid>' + ''.join(f'<w:gridCol w:w="{9638 // columns}"/>' for _ in range(columns)) + '</w:tblGrid>'
    return f'<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>{borders}</w:tblBorders><w:tblCellMar><w:top w:w="85" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:bottom w:w="85" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr>{grid}{"".join(rows)}</w:tbl>'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, default=ROOT / 'docs/客户操作手册/操作手册.md')
    parser.add_argument('--output', type=Path, default=ROOT / 'out/客户操作手册/客户操作手册.docx')
    args = parser.parse_args()
    source = args.source.read_text(encoding='utf-8')
    version = json.loads((ROOT / 'package.json').read_text())['version']
    if f'适用版本：{version}' not in source:
        raise SystemExit('手册适用版本与项目版本不一致，请先核对内容')
    body = []
    media = {}
    media_relationships = []
    def picture(label, relative):
        candidates = [args.output.parent / relative, args.source.parent / relative]
        path = next((p for p in candidates if p.is_file()), None)
        if path is None:
            raise SystemExit(f"缺少手册插图：{relative}，请先执行图表及截图生成脚本")
        data = path.read_bytes()
        if not data.startswith(b"\x89PNG\r\n\x1a\n"):
            raise SystemExit(f"插图不是 PNG：{relative}")
        width, height = struct.unpack(">II", data[16:24])
        scale = min(6.4 * 914400 / width, 6.7 * 914400 / height)
        cx, cy = int(width * scale), int(height * scale)
        number = len(media) + 1
        name = f"figure{number:02d}.png"
        relation = f"rIdImage{number}"
        media[f"word/media/{name}"] = data
        media_relationships.append(f'<Relationship Id="{relation}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/{name}"/>')
        description = escape(label, {chr(34): "&quot;"})
        return f'<w:p><w:pPr><w:jc w:val="center"/><w:keepNext/><w:spacing w:before="100" w:after="60"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="{cx}" cy="{cy}"/><wp:docPr id="{number}" name="{name}" descr="{description}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="{number}" name="{name}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="{relation}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>' + paragraph(label, "Caption", '<w:jc w:val="center"/>')
    lines = source.splitlines()
    index = 0
    while index < len(lines):
        line = lines[index].strip()
        if line.startswith('```'):
            index += 1
            while index < len(lines) and not lines[index].strip().startswith('```'):
                index += 1
            index += 1
            continue
        figure = re.fullmatch(r'!\[([^]]+)\]\(([^)]+)\)', line)
        if figure:
            body.append(picture(figure.group(1), figure.group(2)))
            index += 1
            continue
        if line.startswith('|'):
            group = []
            while index < len(lines) and lines[index].strip().startswith('|'):
                group.append(lines[index].strip())
                index += 1
            body.append(table(group))
            body.append(paragraph(''))
            continue
        if line.startswith('# '):
            body.append(paragraph(line[2:], 'Title'))
        elif line.startswith('## '):
            body.append(paragraph(line[3:], 'Heading1'))
        elif line.startswith('### '):
            body.append(paragraph(line[4:], 'Heading2'))
        elif line:
            body.append(paragraph(line, 'Step' if re.match(r'^\d+\. ', line) else 'Normal'))
        index += 1
    section = '<w:sectPr><w:headerReference w:type="default" r:id="rIdHeader"/><w:footerReference w:type="default" r:id="rIdFooter"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567"/></w:sectPr>'
    document = f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="{W}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>{"".join(body)}{section}</w:body></w:document>'
    styles = f'''<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="{W}">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="微软雅黑"/><w:color w:val="252B30"/><w:sz w:val="22"/><w:lang w:val="zh-CN" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="340" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="正文"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="标题"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="360" w:after="300"/><w:keepNext/></w:pPr><w:rPr><w:b/><w:sz w:val="42"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="标题 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="300" w:after="160"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="30"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="标题 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="220" w:after="120"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="25"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Step"><w:name w:val="操作步骤"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="340" w:hanging="340"/><w:spacing w:after="95"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="TableText"><w:name w:val="表格正文"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="55" w:line="290" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="20"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="题注"/><w:basedOn w:val="Normal"/><w:pPr><w:keepLines/><w:spacing w:after="180"/></w:pPr><w:rPr><w:color w:val="50616B"/><w:sz w:val="19"/></w:rPr></w:style>
</w:styles>'''
    rel_ns = 'http://schemas.openxmlformats.org/package/2006/relationships'
    office_rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
    relationships = f'<Relationships xmlns="{rel_ns}"><Relationship Id="rIdStyles" Type="{office_rel}styles" Target="styles.xml"/><Relationship Id="rIdHeader" Type="{office_rel}header" Target="header1.xml"/><Relationship Id="rIdFooter" Type="{office_rel}footer" Target="footer1.xml"/>{"".join(media_relationships)}</Relationships>'
    header_content = paragraph(f'展厅应用 · 客户操作手册 · {version}', extra='<w:jc w:val="right"/>')
    header = f'<w:hdr xmlns:w="{W}">{header_content}</w:hdr>'
    footer = f'<w:ftr xmlns:w="{W}"><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>第 </w:t></w:r><w:fldSimple w:instr="PAGE"/><w:r><w:t> 页</w:t></w:r></w:p></w:ftr>'
    stamp = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace('+00:00', 'Z')
    core = f'<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>展厅应用客户操作手册</dc:title><dc:creator>展厅项目组</dc:creator><dc:language>zh-CN</dc:language><cp:version>{version}</cp:version><dcterms:created xsi:type="dcterms:W3CDTF">{stamp}</dcterms:created></cp:coreProperties>'
    overrides = ''.join(f'<Override PartName="/{name}" ContentType="{kind}"/>' for name, kind in [('word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'), ('word/styles.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml'), ('word/header1.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml'), ('word/footer1.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml'), ('docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml')])
    parts = {
        '[Content_Types].xml': f'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>{overrides}</Types>',
        '_rels/.rels': f'<Relationships xmlns="{rel_ns}"><Relationship Id="rIdDocument" Type="{office_rel}officeDocument" Target="word/document.xml"/><Relationship Id="rIdCore" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>',
        'word/document.xml': document, 'word/styles.xml': styles, 'word/header1.xml': header,
        'word/footer1.xml': footer, 'word/_rels/document.xml.rels': relationships, 'docProps/core.xml': core,
    }
    for name, xml in parts.items():
        ET.fromstring(xml)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    temporary = args.output.with_suffix('.docx.pending')
    with ZipFile(temporary, 'w', compression=ZIP_DEFLATED) as archive:
        for name, xml in parts.items():
            archive.writestr(name, xml.encode('utf-8'))
        for name, data in media.items():
            archive.writestr(name, data)
    with ZipFile(temporary) as archive:
        if archive.testzip():
            raise SystemExit('Word 文件完整性校验失败')
    temporary.replace(args.output)
    markdown_output = args.output.parent / "客户操作手册.md"
    if args.source.resolve() != markdown_output.resolve():
        shutil.copyfile(args.source, markdown_output)
    reader_note = f"# 客户操作手册\n\n适用软件版本：{version}。\n\n请直接打开「客户操作手册.docx」。流程图、示意图和操作截图已全部嵌入，可单独发送这个 Word 文件，无需安装 Mermaid。\n\n「客户操作手册.md」保留可编辑正文和 Mermaid 代码；「图表」提供 PNG/SVG；「图表源文件」保留 Mermaid 源文件；「截图」包含黄色编号标注和未标注原图。设备名称、地址、ID、人物与背景为操作示意，现场以实际部署资料为准。\n\n连接操作均从 iPad 的「设置」进入；首次使用建议先读设备连接示意图，再依次完成 Windows、摄像头、云服务及打印机配置。\n"
    reader_note += "\n本次修订适用于地址旁直接搜索、设备自动识别协议及「云服务配置」页签的修复版，摄像头页面不显示协议选择器。ONVIF 可主动搜索，无需向本 App 注册；首次需启用设备服务、准备账号、测试并保存，具体条件见第 4 节。技术参数在「高级设置」。旧版仅有 GB28181 注册流程时，请先更新软件。更新手册不代表已更新安装包。\n"
    (args.output.parent / "阅读说明.md").write_text(reader_note, encoding="utf-8")
    files = [{"文件": str(path.relative_to(args.output.parent)), "字节数": path.stat().st_size, "sha256": hashlib.sha256(path.read_bytes()).hexdigest()} for path in sorted(args.output.parent.rglob("*")) if path.is_file() and path.name != "手册清单.json"]
    manifest = {"版本": version, "Word文件": args.output.name, "插图数": len(media), "Word校验": hashlib.sha256(args.output.read_bytes()).hexdigest(), "图表说明": "Word已嵌入Mermaid渲染图、示意图及操作截图，设备与照片为操作示意", "文件": files}
    (args.output.parent / "手册清单.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tree = ET.fromstring(document)
    print(json.dumps({'文件': str(args.output), '版本': version, '字节数': args.output.stat().st_size, '段落数': len(tree.findall(f'.//{{{W}}}p')), '表格数': len(tree.findall(f'.//{{{W}}}tbl')), '嵌入插图数': len(media)}, ensure_ascii=False))


if __name__ == '__main__':
    main()
