// 8 寸照片统一为横版 8×6 英寸，300 DPI；源图等比完整保留，不静默裁切。
export const PHOTO_WIDTH = 2400;
export const PHOTO_HEIGHT = 1800;
export const PHOTO_DPI = 300;
export function fitImage(width: number, height: number, targetWidth: number, targetHeight: number, mode: 'contain' | 'cover') {
  if (![width, height, targetWidth, targetHeight].every(n => Number.isFinite(n) && n > 0)) throw new Error('照片尺寸无效');
  const scale = Math[mode === 'contain' ? 'min' : 'max'](targetWidth / width, targetHeight / height);
  return { x: (targetWidth - width * scale) / 2, y: (targetHeight - height * scale) / 2, width: width * scale, height: height * scale };
}
export function jpegWithDpi(bytes: Uint8Array, dpi = PHOTO_DPI): Uint8Array {
  if (!Number.isInteger(dpi) || dpi < 1 || dpi > 65535 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('JPEG 照片格式无效');
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) break;
    const marker = bytes[offset + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const length = bytes[offset + 2] * 256 + bytes[offset + 3];
    if (length < 2 || offset + 2 + length > bytes.length) break;
    if (marker === 0xe0 && length >= 16 && [74,70,73,70,0].every((byte, i) => bytes[offset + 4 + i] === byte)) {
      const result = new Uint8Array(bytes);
      result[offset + 11] = 1;
      result[offset + 12] = result[offset + 14] = dpi >> 8;
      result[offset + 13] = result[offset + 15] = dpi & 255;
      return result;
    }
    offset += 2 + length;
  }
  const jfif = new Uint8Array([0xff,0xe0,0,16,74,70,73,70,0,1,1,1,dpi >> 8,dpi & 255,dpi >> 8,dpi & 255,0,0]);
  const result = new Uint8Array(bytes.length + jfif.length);
  result.set(bytes.subarray(0, 2)); result.set(jfif, 2); result.set(bytes.subarray(2), 2 + jfif.length);
  return result;
}
export async function photoJpeg(canvas: HTMLCanvasElement): Promise<Blob> {
  if (canvas.width !== PHOTO_WIDTH || canvas.height !== PHOTO_HEIGHT) throw new Error('照片必须为横版 2400×1800');
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value?.type === 'image/jpeg' ? resolve(value) : reject(new Error('照片生成失败')), 'image/jpeg', 0.94));
  return new Blob([jpegWithDpi(new Uint8Array(await blob.arrayBuffer())).buffer as ArrayBuffer], { type: 'image/jpeg' });
}
