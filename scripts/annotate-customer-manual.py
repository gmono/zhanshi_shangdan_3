#!/usr/bin/env python3
"""为手册实际界面截图添加编号，保留原图并另生成便于阅读的操作区特写。"""
from pathlib import Path
import json
import shutil
from PIL import Image, ImageDraw, ImageFont
ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / 'out/客户操作手册/截图'
fonts = [Path('/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'), Path('/usr/share/fonts/truetype/wqy/wqy-microhei.ttc')]
font_path = next((path for path in fonts if path.is_file()), None)
if font_path is None:
    raise SystemExit('缺少中文字体，请安装 Noto Sans CJK 后重新生成手册标注')
font = ImageFont.truetype(str(font_path), 34)
font_small = ImageFont.truetype(str(font_path), 30)
raw_dir = BASE / '原始截图'
raw_dir.mkdir(exist_ok=True)
metadata = json.loads((ROOT / 'tmp/manual-tools/截图标注位置.json').read_text())
for shot in metadata:
    path = BASE / shot['file']
    raw = raw_dir / shot['file']
    shutil.copyfile(path, raw)
    image = Image.open(path).convert('RGB')
    draw = ImageDraw.Draw(image)
    scale, clip = shot['scale'], shot['clip']
    for mark in shot['marks']:
        x = int((mark['x'] - clip['x']) * scale)
        y = int((mark['y'] - clip['y']) * scale)
        width, height = int(mark['width'] * scale), int(mark['height'] * scale)
        if x + width < 0 or y + height < 0 or x >= image.width or y >= image.height:
            continue
        draw.rounded_rectangle((x-4, y-4, x+width+4, y+height+4), radius=12, outline='#f0c76a', width=5)
        cx = min(max(x+18, 29), image.width-29)
        cy = min(max(y+18, 29), image.height-29)
        draw.ellipse((cx-26, cy-26, cx+26, cy+26), fill='#f0c76a', outline='#242f35', width=2)
        draw.text((cx, cy-2), str(mark['number']), font=font, fill='#1b2830', anchor='mm')
    image.save(path)


def crop_for(image, mark, padding_x=50, padding_y=45):
    x, y, width, height = [int(mark[key]*2) for key in ['x', 'y', 'width', 'height']]
    return image.crop((max(0,x-padding_x),max(0,y-padding_y),min(image.width,x+width+padding_x),min(image.height,y+height+padding_y)))

home = next(item for item in metadata if item['file'].startswith('07-'))
original = Image.open(raw_dir / home['file']).convert('RGB')
cards=[]
for mark, title in zip(home['marks'], ['① 首页：点击「拍照」进入镜头遥控', '② 首页地图操作区：点击齿轮进入「设置」']):
    crop=crop_for(original,mark,140,55)
    target_width=1300
    factor=min(target_width/crop.width,2.5)
    crop=crop.resize((int(crop.width*factor),int(crop.height*factor)),Image.Resampling.LANCZOS)
    card=Image.new('RGB',(1400,crop.height+110),'white');d=ImageDraw.Draw(card)
    d.text((35,25),title,font=font,fill='#243642');card.paste(crop,((1400-crop.width)//2,88));cards.append(card)
canvas=Image.new('RGB',(1400,sum(card.height for card in cards)+30),'white');offset=0
for card in cards:canvas.paste(card,(0,offset));offset+=card.height+15
canvas.save(BASE/'12-首页按钮特写.png')

status=Image.open(BASE/'11-打印任务状态.png').convert('RGB')
shot=next(item for item in metadata if item['file'].startswith('11-'))
if shot['marks']:
    mark=shot['marks'][0];y=int(mark['y']*2)
    status.crop((0,max(0,y-240),status.width,min(status.height,y+int(mark['height']*2)+80))).save(BASE/'13-打印状态特写.png')
print(f'已标注 {len(metadata)} 张界面截图，保留原始截图，并生成首页与打印状态特写')
