import { describe, expect, it } from 'vitest';
import { baiduCloudValidation, emptyBaiduSummary, normalizeBaiduCloud, parseBaiduCloudJson, type BaiduCloudConfig } from './baiduCloudConfig';

const config: BaiduCloudConfig = { version: 1, provider: 'baidu', appId: '123456789', apiKey: 'test-api-key', secretKey: 'test-secret-key' };
describe('百度云标准 JSON 配置', () => {
  it('读取标准配置和 UTF-8 BOM，去除字段前后空格', () => {
    expect(parseBaiduCloudJson('\uFEFF' + JSON.stringify({ ...config, appId: ' 123456789 ', apiKey: ' test-api-key ' }))).toEqual(config);
    expect(normalizeBaiduCloud(config)).toEqual(config);
  });
  it('拒绝格式、版本、未知字段和缺失凭据', () => {
    for (const value of ['[]', '{}', 'null', '{broken', JSON.stringify({ ...config, version: 2 }), JSON.stringify({ ...config, endpoint: 'https://example.invalid' }), JSON.stringify({ ...config, secretKey: '' }), JSON.stringify({ ...config, appId: 123456789 })]) {
      expect(() => parseBaiduCloudJson(value)).toThrow();
    }
  });
  it('拒绝超大文件，错误信息不回显凭据', () => {
    expect(() => parseBaiduCloudJson(' '.repeat(32769))).toThrow('32 KB');
    expect(() => parseBaiduCloudJson('{"apiKey":"private-test-value",broken}')).toThrow('JSON 格式无效');
  });
  it('只有同一 App ID 可保留已保存密钥，导入文件不允许缺少密钥', () => {
    const blank = { ...config, apiKey: '', secretKey: '' };
    const saved = { ...emptyBaiduSummary, configured: true, appId: config.appId, hasApiKey: true, hasSecretKey: true };
    expect(baiduCloudValidation(blank, saved)).toBe('');
    expect(baiduCloudValidation({ ...blank, appId: '999' }, saved)).toContain('API Key');
    expect(baiduCloudValidation(blank)).toContain('API Key');
    expect(() => parseBaiduCloudJson(JSON.stringify(blank))).toThrow();
  });
});
