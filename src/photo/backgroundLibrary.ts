import { getRole } from '../platform/role';
import { PHOTO_WIDTH, PHOTO_HEIGHT, PHOTO_DPI, fitImage, photoJpeg } from './photoFormat';

export interface BackgroundImage { id: string; name: string; image: Blob; thumbnail: Blob; width: number; height: number; dpi: number; createdAt: number }
interface StoredBackground extends Omit<BackgroundImage, 'image' | 'thumbnail'> { image: ArrayBuffer | Blob; thumbnail: ArrayBuffer | Blob }
const DATABASE = 'exhibition-ios-photo-library-v1';
const STORE = 'backgrounds';
export function requirePhotoController() {
  if (getRole() !== 'controller') throw new Error('图片库和照片处理仅限 iOS 控制端');
}
export function photoId(prefix = 'photo') {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `${prefix}-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;
}
function database(): Promise<IDBDatabase> {
  requirePhotoController();
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('图片库无法打开'));
    request.onblocked = () => reject(new Error('图片库正在使用，请稍后重试'));
  });
}
async function transact<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const request = operation(transaction.objectStore(STORE));
    transaction.oncomplete = () => { db.close(); resolve(request.result); };
    transaction.onerror = transaction.onabort = () => { db.close(); reject(new Error(transaction.error?.name === 'QuotaExceededError' ? '图片库空间不足，请删除部分图片' : '图片库保存失败')); };
  });
}
export const backgroundLibrary = {
  async list(): Promise<BackgroundImage[]> {
    const records = await transact<StoredBackground[]>('readonly', store => store.getAll());
    return records.map(record => ({ ...record, image: new Blob([record.image], { type: 'image/jpeg' }), thumbnail: new Blob([record.thumbnail], { type: 'image/jpeg' }) })).sort((a, b) => b.createdAt - a.createdAt);
  },
  async add(image: BackgroundImage): Promise<void> {
    requirePhotoController();
    // 以二进制持久化，不依赖 WebKit 临时 Blob 文件的生命周期；兼容读取旧 Blob 记录。
    const stored: StoredBackground = { ...image, image: await image.image.arrayBuffer(), thumbnail: await image.thumbnail.arrayBuffer() };
    await transact('readwrite', store => store.put(stored));
  },
  async remove(id: string): Promise<void> { await transact('readwrite', store => store.delete(id)); },
};

export async function openPhoto(blob: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(blob);
  const image = new Image();
  return new Promise((resolve, reject) => {
    image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片无法读取，请使用 JPEG、PNG 或兼容的照片格式')); };
    image.src = url;
  });
}
export function canvasBlob(canvas: HTMLCanvasElement, type = 'image/jpeg', quality = 0.94): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('照片生成失败')), type, quality));
}
export async function importBackground(file: File): Promise<BackgroundImage> {
  requirePhotoController();
  if (!file.type.startsWith('image/') || file.size > 20 * 1024 * 1024) throw new Error('请选择不超过 20 MB 的图片');
  const image = await openPhoto(file);
  if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 64_000_000) throw new Error('图片尺寸过大或无效');
  const canvas = document.createElement('canvas');
  canvas.width = PHOTO_WIDTH; canvas.height = PHOTO_HEIGHT;
  const context = canvas.getContext('2d'); if (!context) throw new Error('图片处理不可用');
  context.fillStyle = '#ffffff'; context.fillRect(0, 0, canvas.width, canvas.height);
  const rect = fitImage(image.naturalWidth, image.naturalHeight, PHOTO_WIDTH, PHOTO_HEIGHT, 'contain');
  context.drawImage(image, rect.x, rect.y, rect.width, rect.height);
  const normalized = await photoJpeg(canvas);
  const thumbnail = document.createElement('canvas'); thumbnail.width = 160; thumbnail.height = 120;
  const thumb = thumbnail.getContext('2d'); if (!thumb) throw new Error('缩略图生成失败');
  const fit = Math.max(160 / canvas.width, 120 / canvas.height);
  thumb.drawImage(canvas, (160 - canvas.width * fit) / 2, (120 - canvas.height * fit) / 2, canvas.width * fit, canvas.height * fit);
  const result: BackgroundImage = { id: photoId('bg'), name: file.name.replace(/\.[^.]+$/, '').slice(0, 80) || '背景图片', image: normalized, thumbnail: await canvasBlob(thumbnail, 'image/jpeg', 0.8), width: canvas.width, height: canvas.height, dpi: PHOTO_DPI, createdAt: Date.now() };
  await backgroundLibrary.add(result);
  return result;
}
