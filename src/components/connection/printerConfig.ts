import { invoke, isTauri } from '@tauri-apps/api/core';

export interface PrinterConfig { name: string; uri: string }
export interface DiscoveredPrinter extends PrinterConfig { model: string; location: string }
export interface PrinterCapabilities { name: string; state: string; acceptingJobs: boolean; formats: string[]; media: string[] }
export interface PrinterTest { testToken: string; expiresInMs: number; capabilities: PrinterCapabilities }
export interface PrinterApi {
  load(): Promise<PrinterConfig | null>;
  discover(): Promise<DiscoveredPrinter[]>;
  test(config: PrinterConfig): Promise<PrinterTest>;
  save(config: PrinterConfig, testToken: string): Promise<PrinterConfig>;
}
export const emptyPrinter: PrinterConfig = { name: '', uri: '' };
export const normalizePrinter = (config: PrinterConfig): PrinterConfig => ({ name: config.name.trim(), uri: config.uri.trim() });
export function printerValidation(config: PrinterConfig): string {
  if (!config.name.trim() || config.name.trim().length > 160) return '请输入打印机名称（不超过 160 字）';
  try {
    const url = new URL(config.uri.trim());
    if (!['ipp:', 'ipps:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash || config.uri.length > 2048) throw Error();
    if (!url.pathname || url.pathname === '/') return '请填写完整的打印队列路径';
  } catch { return '请输入完整的 ipp:// 或 ipps:// 打印机地址'; }
  return '';
}
function nativeOnly() { if (!isTauri()) throw Error('请在 iOS App 中连接打印机'); }
export const nativePrinterApi: PrinterApi = {
  load: async () => { nativeOnly(); return invoke<PrinterConfig | null>('printer_get_config'); },
  discover: async () => { nativeOnly(); return invoke<DiscoveredPrinter[]>('printer_discover'); },
  test: async config => { nativeOnly(); return invoke<PrinterTest>('printer_test_connection', { config }); },
  save: async (config, testToken) => { nativeOnly(); return invoke<PrinterConfig>('printer_save_config', { config, testToken }); },
};
