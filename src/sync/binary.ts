export function binaryBlob(value: { contentType: string; data: string }, limit = 8 * 1024 * 1024): Blob {
  if (!value || value.contentType !== 'image/jpeg' || typeof value.data !== 'string' || value.data.length > Math.ceil(limit / 3) * 4) throw new Error('图片响应无效');
  let decoded: string;
  try { decoded = atob(value.data); } catch { throw new Error('图片数据无效'); }
  if (decoded.length < 4 || decoded.length > limit || decoded.charCodeAt(0) !== 255 || decoded.charCodeAt(1) !== 216 || decoded.charCodeAt(decoded.length - 2) !== 255 || decoded.charCodeAt(decoded.length - 1) !== 217) throw new Error('图片不完整或超过大小限制');
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index);
  return new Blob([bytes], { type: value.contentType });
}
export async function encodeBlob(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let index = 0; index < bytes.length; index += 8192) binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  return btoa(binary);
}
