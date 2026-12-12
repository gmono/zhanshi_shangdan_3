import { beforeEach, describe, expect, it, vi } from 'vitest';
const { role, segment } = vi.hoisted(() => ({ role: vi.fn(() => 'controller'), segment: vi.fn() }));
vi.mock('../platform/role', () => ({ getRole: role }));
vi.mock('../components/connection/baiduCloudConfig', () => ({ segmentBaiduPhoto: segment }));
import { capturePhoto, composePhoto, extractPerson, publishPhoto, type PhotoSession } from './photoPipeline';
import { backgroundLibrary, importBackground } from './backgroundLibrary';

const session: PhotoSession = { id: `photo-${'a'.repeat(32)}`, original: new Blob(['photo'], { type: 'image/jpeg' }), foreground: null, phase: 'processing', error: '' };
beforeEach(() => { vi.restoreAllMocks(); role.mockReturnValue('controller'); segment.mockReset(); vi.stubGlobal('fetch', vi.fn()); });
describe('iOS 照片处理边界', () => {
  it('Windows 不获取原图、不打开图片库、不抠图、不合成、不发布', async () => {
    role.mockReturnValue('display');
    const blob = new Blob(['photo'], { type: 'image/jpeg' });
    for (const operation of [() => capturePhoto(vi.fn()), () => extractPerson(session), () => composePhoto(blob, blob, null), () => publishPhoto(vi.fn(), blob, session.id, 1, new AbortController().signal), () => backgroundLibrary.list(), () => backgroundLibrary.remove('id'), () => importBackground(new File(['x'], 'x.png', { type: 'image/png' }))]) await expect(operation()).rejects.toThrow('仅限 iOS');
    expect(fetch).not.toHaveBeenCalled(); expect(segment).not.toHaveBeenCalled();
  });
  it('iOS 通过现有 WebSocket RPC 获取 Windows 拍摄的真实 JPEG', async () => {
    const photo = new Uint8Array([0xff, 0xd8, 0x11, 0x22, 0xff, 0xd9]);
    const rpc = vi.fn().mockResolvedValue({ contentType: 'image/jpeg', data: btoa(String.fromCharCode(...photo)) });
    const result = await capturePhoto(rpc);
    expect(result.type).toBe('image/jpeg');
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(photo);
    expect(rpc).toHaveBeenCalledWith('camera.capture', {}, 15000);
    expect(fetch).not.toHaveBeenCalled();
    expect(segment).not.toHaveBeenCalled();
  });
  it('拍照失败原样报错，不返回假照片或进入后续 API', async () => {
    const rpc = vi.fn().mockRejectedValue(new Error('摄像头未连接'));
    await expect(capturePhoto(rpc)).rejects.toThrow('摄像头未连接');
    expect(segment).not.toHaveBeenCalled();
  });
  it('仅明确执行处理时调用原生 API，并绑定拍照 ID', async () => {
    segment.mockResolvedValue({ photoId: session.id, personNum: 1, foregroundBase64: btoa('foreground') });
    const foreground = await extractPerson(session);
    expect(segment).toHaveBeenCalledTimes(1); expect(segment).toHaveBeenCalledWith(session.id, session.original);
    expect(foreground.type).toBe('image/png');
  });
});
