import { invoke, isTauri } from '@tauri-apps/api/core';

export interface BaiduCloudConfig {
  version: 1;
  provider: 'baidu';
  appId: string;
  apiKey: string;
  secretKey: string;
}
export interface BaiduCloudSummary {
  appId: string;
  configured: boolean;
  hasApiKey: boolean;
  hasSecretKey: boolean;
}
export interface BaiduCloudTest { testToken: string; expiresInMs: number }
export interface BaiduCloudApi {
  load(): Promise<BaiduCloudSummary>;
  test(config: BaiduCloudConfig): Promise<BaiduCloudTest>;
  save(config: BaiduCloudConfig, testToken: string): Promise<BaiduCloudSummary>;
}
export const emptyBaiduCloud: BaiduCloudConfig = { version: 1, provider: 'baidu', appId: '', apiKey: '', secretKey: '' };
export const emptyBaiduSummary: BaiduCloudSummary = { appId: '', configured: false, hasApiKey: false, hasSecretKey: false };
const credential = (value: string) => /^[\x21-\x7e]{1,4096}$/.test(value);

export function baiduCloudValidation(config: BaiduCloudConfig, saved?: BaiduCloudSummary): string {
  if (config.version !== 1 || config.provider !== 'baidu') return '不支持的百度云配置版本';
  if (!/^\d{1,32}$/.test(config.appId.trim())) return '请输入有效的 App ID';
  const preserve = saved?.configured && config.appId.trim() === saved.appId;
  if ((!config.apiKey.trim() && !(preserve && saved.hasApiKey)) || (config.apiKey.trim() && !credential(config.apiKey.trim()))) return '请输入有效的 API Key';
  if ((!config.secretKey.trim() && !(preserve && saved.hasSecretKey)) || (config.secretKey.trim() && !credential(config.secretKey.trim()))) return '请输入有效的 Secret Key';
  return '';
}
export const normalizeBaiduCloud = (config: BaiduCloudConfig): BaiduCloudConfig => ({
  version: 1, provider: 'baidu', appId: config.appId.trim(), apiKey: config.apiKey.trim(), secretKey: config.secretKey.trim(),
});

export function parseBaiduCloudJson(text: string): BaiduCloudConfig {
  if (new TextEncoder().encode(text).length > 32768) throw new Error('配置文件不能超过 32 KB');
  let value: unknown;
  try { value = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw new Error('JSON 格式无效'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('百度云配置格式无效');
  const config = value as Record<string, unknown>;
  const allowed = ['version', 'provider', 'appId', 'apiKey', 'secretKey'];
  if (Object.keys(config).some(key => !allowed.includes(key))) throw new Error('配置文件包含不支持的字段');
  if (config.version !== 1 || config.provider !== 'baidu') throw new Error('不支持的百度云配置版本');
  if (!['appId', 'apiKey', 'secretKey'].every(key => typeof config[key] === 'string')) throw new Error('配置文件缺少 App ID、API Key 或 Secret Key');
  const normalized = normalizeBaiduCloud(config as unknown as BaiduCloudConfig);
  const error = baiduCloudValidation(normalized);
  if (error) throw new Error(error);
  return normalized;
}

export interface BaiduForeground { photoId: string; foregroundBase64: string; personNum: number }

// 仅由拍照操作的发起端显式调用；同步订阅和背景选择不得触发此函数。
export async function segmentBaiduPhoto(photoId: string, photo: Blob): Promise<BaiduForeground> {
  if (!isTauri()) throw new Error('照片处理服务不可用');
  if (!['image/jpeg', 'image/png'].includes(photo.type)) throw new Error('请选择 JPEG 或 PNG 照片');
  if (photo.size > 4 * 1024 * 1024) throw new Error('照片过大');
  const photoBase64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = typeof reader.result === 'string' ? reader.result.split(',')[1] : '';
      if (value) resolve(value); else reject(new Error('照片读取失败'));
    };
    reader.onerror = () => reject(new Error('照片读取失败'));
    reader.readAsDataURL(photo);
  });
  return invoke<BaiduForeground>('baidu_cloud_segment_photo', { photoId, photoBase64 });
}

const nativeOnly = () => { if (!isTauri()) throw new Error('安全存储不可用'); };
export const nativeBaiduCloudApi: BaiduCloudApi = {
  load: () => isTauri() ? invoke<BaiduCloudSummary>('baidu_cloud_get_config') : Promise.resolve(emptyBaiduSummary),
  test: config => { nativeOnly(); return invoke<BaiduCloudTest>('baidu_cloud_test_config', { config }); },
  save: (config, testToken) => { nativeOnly(); return invoke<BaiduCloudSummary>('baidu_cloud_save_config', { config, testToken }); },
};
