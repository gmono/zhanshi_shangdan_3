import { invoke, isTauri } from '@tauri-apps/api/core';
export interface PrintJob { ticket: string; state: 'submitted' | 'processing' | 'completed' | 'canceled' | 'failed' | 'unknown'; message: string; canQuery: boolean }
export async function printPhoto(blob: Blob): Promise<PrintJob> {
  if (!isTauri()) throw Error('请在 iOS App 中打印照片');
  if (blob.type !== 'image/jpeg' || blob.size > 8 * 1024 * 1024) throw Error('当前照片格式不适合打印');
  const jpegBase64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(Error('读取打印照片失败'));
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result.split(',')[1]) : reject(Error('读取打印照片失败'));
    reader.readAsDataURL(blob);
  });
  const random = crypto.getRandomValues(new Uint8Array(16));
  const requestId = 'print-' + Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('');
  return invoke<PrintJob>('printer_print_photo', { requestId, jpegBase64 });
}
export function getPrintJob(ticket: string) { return invoke<PrintJob>('printer_get_job', { ticket }); }
