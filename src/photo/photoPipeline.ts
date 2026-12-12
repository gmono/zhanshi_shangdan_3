import { openPhoto, requirePhotoController } from './backgroundLibrary';
import { PHOTO_WIDTH, PHOTO_HEIGHT, fitImage, photoJpeg } from './photoFormat';
import { segmentBaiduPhoto } from '../components/connection/baiduCloudConfig';

import type { PhotoPreview } from './preview';
import { binaryBlob, encodeBlob } from '../sync/binary';
import type { Rpc } from '../sync/rpcClient';
export type { PhotoPreview } from './preview';
export interface PhotoSession { id: string; original: Blob; foreground: Blob | null; phase: 'processing' | 'ready' | 'error'; error: string }
export async function capturePhoto(rpc: Rpc): Promise<Blob> {
  requirePhotoController();
  const result = await rpc<{ contentType: string; data: string }>('camera.capture', {}, 15000);
  const photo = binaryBlob(result, 16 * 1024 * 1024);
  if (photo.type !== 'image/jpeg' || photo.size < 4) throw new Error('相机返回的照片格式无效');
  return photo;
}
export async function extractPerson(session: PhotoSession): Promise<Blob> {
  requirePhotoController();
  const result = await segmentBaiduPhoto(session.id, session.original);
  if (result.photoId !== session.id || result.personNum < 1) throw new Error('人像处理结果无效');
  const bytes = atob(result.foregroundBase64);
  return new Blob([Uint8Array.from(bytes, character => character.charCodeAt(0))], { type: 'image/png' });
}
export async function composePhoto(original: Blob, foreground: Blob, background: Blob | null): Promise<Blob> {
  requirePhotoController();
  const canvas = document.createElement('canvas'); canvas.width = PHOTO_WIDTH; canvas.height = PHOTO_HEIGHT;
  const context = canvas.getContext('2d'); if (!context) throw new Error('照片合成不可用');
  context.fillStyle = '#ffffff'; context.fillRect(0, 0, PHOTO_WIDTH, PHOTO_HEIGHT);
  if (background) {
    const image = await openPhoto(background), rect = fitImage(image.naturalWidth, image.naturalHeight, PHOTO_WIDTH, PHOTO_HEIGHT, 'cover');
    context.drawImage(image, rect.x, rect.y, rect.width, rect.height);
  }
  const subject = await openPhoto(background ? foreground : original);
  const rect = fitImage(subject.naturalWidth, subject.naturalHeight, PHOTO_WIDTH, PHOTO_HEIGHT, 'contain');
  context.drawImage(subject, rect.x, rect.y, rect.width, rect.height);
  return photoJpeg(canvas);
}
export async function publishPhoto(rpc: Rpc, photo: Blob, id: string, version: number, signal: AbortSignal): Promise<PhotoPreview> {
  requirePhotoController();
  if (photo.type !== 'image/jpeg') throw new Error('预览图格式无效');
  const result = await rpc<{ resourceId: string }>('photo.publish', { contentType: 'image/jpeg', kind: 'final-composite', data: await encodeBlob(photo) }, 20000, signal);
  if (!/^[a-f0-9]{64}$/.test(result.resourceId)) throw new Error('预览同步响应无效');
  return { photoId: id, resourceId: result.resourceId, version };
}
