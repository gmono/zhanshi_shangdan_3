import { describe, expect, it } from 'vitest';
import { normalizePrinter, printerValidation } from './printerConfig';
describe('打印机地址与配置', () => {
  it('接受带队列的 IPP/IPPS 地址并保留发现端口', () => {
    for (const uri of ['ipp://192.168.1.60:631/ipp/print', 'ipps://photo.local:443/ipp/print', 'ipp://[fd00::1]:8631/ipp/print']) expect(printerValidation({ name: '照片打印机', uri })).toBe('');
    expect(normalizePrinter({ name: ' 大厅 ', uri: ' ipp://photo.local/ipp/print ' })).toEqual({ name: '大厅', uri: 'ipp://photo.local/ipp/print' });
  });
  it('拒绝网页登录地址、嵌入密码和不完整队列', () => {
    for (const uri of ['http://192.168.1.60/', 'ipp://user:password@photo.local/ipp/print', 'ipp://photo.local/', 'ipp://photo.local/ipp/print?password=x', 'ipp://photo.local/ipp/print#x']) expect(printerValidation({ name: '照片打印机', uri })).not.toBe('');
    expect(printerValidation({ name: '', uri: 'ipp://photo.local/ipp/print' })).not.toBe('');
  });
});
