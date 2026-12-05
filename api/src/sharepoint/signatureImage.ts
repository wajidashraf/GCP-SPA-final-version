import { SlaServiceError } from '../sla/portalScope.js';

export interface SignatureImageContent {
  bytes: Uint8Array;
  contentType: 'image/png' | 'image/jpeg';
}
export interface SignatureImageIo {
  drive(): Promise<{ id: string; webUrl: string }>;
  item(path: string): Promise<{ id: string; size: number; eTag?: string; file?: { mimeType?: string } }>;
  content(itemId: string, etag?: string): Promise<ArrayBuffer>;
  rootFolder: string;
}
const MAX_BYTES = 5 * 1024 * 1024;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const unavailable = (): never => { throw new SlaServiceError('The signature image is unavailable.', 404); };

/** Preset opaque site/drive IDs are supported by uploads and must work for signatures too. */
export async function resolveConfiguredSignatureHostname(config: { sharepointHostname: string; sharepointSiteId: string }, drive: () => Promise<{ webUrl: string }>): Promise<string> {
  const configured = config.sharepointHostname || (config.sharepointSiteId.includes(',') ? config.sharepointSiteId.split(',')[0] : '');
  if (configured) {
    const host = configured.toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z0-9.-]+$/.test(host) || new URL(`https://${host}`).hostname !== host) return unavailable();
    return host;
  }
  const url = new URL((await drive()).webUrl);
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return unavailable();
  return url.hostname.toLowerCase();
}

/** Reusing an image retains its original upload folder, including reuse-of-reuse. */
export function signatureImageSourceRequestId(value: string): string {
  try {
    const url = new URL(value);
    const path = decodeURIComponent(url.pathname);
    const source = /\/signatures\/([0-9a-f-]{36})\/[^/]+$/i.exec(path)?.[1];
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || !source || !GUID.test(source)) return unavailable();
    return source.toLowerCase();
  } catch { return unavailable(); }
}

/** Only a signature file under its stored source request in the configured drive. */
export function signatureDriveItemPath(value: string, driveWebUrl: string, sourceRequestId: string, rootFolder = ''): string {
  if (!GUID.test(sourceRequestId) || /[\\/%]/.test(rootFolder)) return unavailable();
  try {
    const url = new URL(value), drive = new URL(driveWebUrl);
    if (url.protocol !== 'https:' || url.origin !== drive.origin || url.username || url.password || url.hash) return unavailable();
    const base = decodeURIComponent(drive.pathname).replace(/\/$/, '') + '/';
    const path = decodeURIComponent(url.pathname);
    if (!path.toLowerCase().startsWith(base.toLowerCase())) return unavailable();
    const relative = path.slice(base.length);
    if (/[\\%]/.test(relative)) return unavailable();
    const parts = relative.split('/');
    const prefix = [...(rootFolder ? [rootFolder] : []), 'signatures', sourceRequestId];
    if (parts.length !== prefix.length + 1 || prefix.some((part, i) => parts[i].toLowerCase() !== part.toLowerCase()) || !parts.at(-1) || parts.some(part => part === '.' || part === '..')) return unavailable();
    return parts.map(encodeURIComponent).join('/');
  } catch { return unavailable(); }
}

export async function readConfiguredSignatureImage(url: string, sourceRequestId: string, io: SignatureImageIo): Promise<SignatureImageContent> {
  const drive = await io.drive();
  const path = signatureDriveItemPath(url, drive.webUrl, sourceRequestId, io.rootFolder);
  const item = await io.item(path);
  const type = item.file?.mimeType?.toLowerCase();
  if (!item.id || !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > MAX_BYTES || !['image/png', 'image/jpeg'].includes(type ?? '')) return unavailable();
  const bytes = new Uint8Array(await io.content(item.id, item.eTag));
  if (bytes.byteLength !== item.size || bytes.byteLength > MAX_BYTES) return unavailable();
  const png = [137, 80, 78, 71, 13, 10, 26, 10];
  const valid = type === 'image/png'
    ? png.every((value, i) => bytes[i] === value)
    : bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (!valid) return unavailable();
  return { bytes, contentType: type as SignatureImageContent['contentType'] };
}
