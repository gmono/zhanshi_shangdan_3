export interface CameraConnection {
  protocol: 'onvif' | 'gb28181';
  address: string;
  sipPort: number;
  deviceId: string;
  channelId: string;
  password: string;
  onvifPort: number;
  onvifTls: boolean;
  servicePath: string;
  username: string;
  profileToken: string;
}
export interface SavedCamera {
  enabled: boolean;
  revision: number;
  config: CameraConnection;
  hasPassword: boolean;
  platform: { id: string; domain: string; sipPort: number };
}
export interface DiscoveredCamera {
  protocol: 'onvif' | 'gb28181';
  name?: string;
  address: string;
  sipPort: number;
  deviceId: string;
  channelId: string;
  registered: boolean;
  onvifPort?: number;
  onvifTls?: boolean;
  servicePath?: string;
}
export interface CameraGrant { testToken: string; expiresInMs: number; profiles?: Array<{ token: string; name: string }> }
export const emptyCamera: CameraConnection = { protocol: 'onvif', address: '', sipPort: 5060, deviceId: '', channelId: '', password: '', onvifPort: 80, onvifTls: false, servicePath: '/onvif/device_service', username: '', profileToken: '' };
export const normalizeCamera = (draft: CameraConnection): CameraConnection => ({
  ...draft, address: draft.address.trim(), deviceId: draft.deviceId.trim(), channelId: draft.channelId.trim(), username: draft.username.trim(), servicePath: draft.servicePath.trim(),
});
const validAddress = (address: string) => {
  if (!/^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(address)) return false;
  const octets = address.split('.').map(Number);
  return octets[0] > 0 && octets[0] < 224 && address !== '255.255.255.255';
};
export const sameCamera = (a: CameraConnection, b: CameraConnection) => a.protocol === b.protocol && a.address === b.address && (a.protocol === 'onvif' ? a.onvifPort === b.onvifPort && a.onvifTls === b.onvifTls && a.servicePath === b.servicePath && a.username === b.username : a.sipPort === b.sipPort && a.deviceId === b.deviceId && a.channelId === b.channelId);
export function cameraValidation(draft: CameraConnection, saved?: SavedCamera): string {
  const config = normalizeCamera(draft);
  if (!validAddress(config.address)) return '请输入有效的摄像头 IPv4 地址，例如 192.168.1.50（不含协议和端口）';
  if (config.protocol === 'onvif') {
    if (!Number.isInteger(config.onvifPort) || config.onvifPort < 1 || config.onvifPort > 65535) return '服务端口必须在 1 到 65535 之间';
    if (!config.servicePath.startsWith('/') || config.servicePath.length > 1024 || /[\r\n]/.test(config.servicePath)) return '摄像头服务路径无效';
    if (new TextEncoder().encode(config.username).length > 128 || new TextEncoder().encode(config.password).length > 128 || [...config.username + config.password].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return '摄像头账号或密码无效';
    return '';
  }
  if (!Number.isInteger(config.sipPort) || config.sipPort < 1 || config.sipPort > 65535) return 'SIP 端口必须在 1 到 65535 之间';
  if (!/^\d{20}$/.test(config.deviceId)) return '设备 ID 必须是 20 位数字';
  if (!/^\d{20}$/.test(config.channelId)) return '通道 ID 必须是 20 位数字';
  const preserve = saved?.enabled && saved.hasPassword && sameCamera(config, saved.config);
  if (!config.password && !preserve) return '请输入摄像头 GB28181 密码';
  if (new TextEncoder().encode(config.password).length > 128 || [...config.password].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return 'GB28181 密码不能超过 128 字节或包含控制字符';
  return '';
}

// 不使用较新 WebKit 才有的 AbortSignal.timeout；退出设置、修改草稿与超时均能取消请求。
export async function cameraRequest<T>(host: string, path: string, options: { body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  options.signal?.addEventListener('abort', cancel);
  if (options.signal?.aborted) cancel();
  const timer = setTimeout(cancel, path === 'test-connection' ? 40000 : path === 'devices' ? 10000 : 5000);
  try {
    const response = await fetch(`http://${host}:1422/camera/${path}`, {
      method: options.body === undefined ? 'GET' : 'POST', signal: controller.signal,
      ...(options.body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options.body) }),
      cache: 'no-store',
    });
    const body = await response.json() as T & { message?: unknown };
    if (!response.ok) throw new Error(typeof body.message === 'string' ? body.message : `相机服务返回错误 ${response.status}`);
    return body;
  } catch (reason) {
    if (controller.signal.aborted) throw new Error('相机服务连接超时或请求已取消，请检查 Windows 地址及 1422 端口后重试');
    if (reason instanceof TypeError) throw new Error(`无法连接 Windows 相机服务 ${host}:1422，请检查网络和防火墙`);
    throw reason;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
  }
}
