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
    for (const operation of [() => capturePhoto('127.0.0.1'), () => extractPerson(session), () => composePhoto(blob, blob, null), () => publishPhoto('127.0.0.1', blob, session.id, 1, new AbortController().signal), () => backgroundLibrary.list(), () => backgroundLibrary.remove('id'), () => importBackground(new File(['x'], 'x.png', { type: 'image/png' }))]) await expect(operation()).rejects.toThrow('仅限 iOS');
    expect(fetch).not.toHaveBeenCalled(); expect(segment).not.toHaveBeenCalled();
  });
  it('iOS 控制 Windows 拍照后直接取得 JPEG，不从演示资源取图', async () => {
    const photo = new Blob(['jpeg'], { type: 'image/jpeg' });
    vi.mocked(fetch).mockResolvedValue({ ok: true, headers: new Headers({ 'content-type': 'image/jpeg' }), blob: async () => photo } as Response);
    expect(await capturePhoto('192.168.1.9')).toBe(photo);
    expect(fetch).toHaveBeenCalledWith('http://192.168.1.9:1422/camera/capture', expect.objectContaining({ method: 'POST', cache: 'no-store', signal: expect.any(AbortSignal) }));
    expect(segment).not.toHaveBeenCalled();
  });
  it('拍照失败原样报错，不返回假照片或进入后续 API', async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: false, json: async () => ({ message: '摄像头未连接' }) } as Response);
    await expect(capturePhoto('192.168.1.9')).rejects.toThrow('摄像头未连接');
    expect(segment).not.toHaveBeenCalled();
  });
  it('仅明确执行处理时调用原生 API，并绑定拍照 ID', async () => {
    segment.mockResolvedValue({ photoId: session.id, personNum: 1, foregroundBase64: btoa('foreground') });
    const foreground = await extractPerson(session);
    expect(segment).toHaveBeenCalledTimes(1); expect(segment).toHaveBeenCalledWith(session.id, session.original);
    expect(foreground.type).toBe('image/png');
  });
});
