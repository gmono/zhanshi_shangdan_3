import { describe, expect, it } from 'vitest';
import { PHOTO_WIDTH, PHOTO_HEIGHT, PHOTO_DPI, fitImage, jpegWithDpi } from './photoFormat';

describe('8 寸横版照片规范', () => {
  it('统一为 2400×1800、300 DPI，即横向 8×6 英寸', () => {
    expect([PHOTO_WIDTH, PHOTO_HEIGHT, PHOTO_DPI]).toEqual([2400, 1800, 300]);
    expect([PHOTO_WIDTH / PHOTO_DPI, PHOTO_HEIGHT / PHOTO_DPI]).toEqual([8, 6]);
  });
  it('竖图完整等比放入横版，不裁切、不拉伸', () => {
    expect(fitImage(100, 200, PHOTO_WIDTH, PHOTO_HEIGHT, 'contain')).toEqual({ x: 750, y: 0, width: 900, height: 1800 });
    expect(fitImage(4000, 1000, PHOTO_WIDTH, PHOTO_HEIGHT, 'contain')).toEqual({ x: 0, y: 600, width: 2400, height: 600 });
  });
  it('原生 4:3 图像填满画面，16:9 完整保留', () => {
    expect(fitImage(400, 300, 2400, 1800, 'contain')).toEqual({ x: 0, y: 0, width: 2400, height: 1800 });
    expect(fitImage(1280, 720, 2400, 1800, 'contain')).toEqual({ x: 0, y: 225, width: 2400, height: 1350 });
    expect(() => fitImage(0, 1, 2400, 1800, 'contain')).toThrow('尺寸');
  });
  it('JPEG 写入真实 300 DPI 元数据，不止修改界面标签', () => {
    const source = new Uint8Array([255,216,255,224,0,16,74,70,73,70,0,1,1,0,0,1,0,1,0,0,255,217]);
    const result = jpegWithDpi(source);
    expect(result.length).toBe(source.length);
    expect(Array.from(result.slice(13, 18))).toEqual([1,1,44,1,44]);
    expect(source[13]).toBe(0);
    expect(jpegWithDpi(result)).toEqual(result);
  });
  it('无 JFIF 时补充密度段，保留原始 JPEG 数据', () => {
    const source = new Uint8Array([255,216,255,225,0,2,255,217]);
    const result = jpegWithDpi(source);
    expect(result.length).toBe(source.length + 18);
    expect(result.slice(20)).toEqual(source.slice(2));
    expect(Array.from(result.slice(13, 18))).toEqual([1,1,44,1,44]);
    expect(() => jpegWithDpi(new Uint8Array([1,2]))).toThrow('JPEG');
  });
});
