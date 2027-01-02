import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { isDeviceId } from '@canopy/protocol/device-relay';
import { pairedLoopbackHost } from './destination';
import { allowPreviewMainFrame } from './request-origin';

export const PREVIEW_PARTITION_GENERATIONS = 8;

export function previewPartitionName(
  deviceId: string,
  generation: number,
): string {
  if (!isDeviceId(deviceId)) throw new Error('Invalid device ID.');
  if (!isGeneration(generation))
    throw new Error('Invalid preview partition generation.');
  return `canopy-browser-remote-${deviceId}-${String(generation)}`;
}

function isGeneration(value: number): boolean {
  return (
    Number.isInteger(value) &&
    value >= 0 &&
    value < PREVIEW_PARTITION_GENERATIONS
  );
}

const CERT_AUTHORITY_INVALID = -202;

function trustHost(host: string): string | null {
  if (pairedLoopbackHost(host) === null) return null;
  const bare =
    host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return bare.toLowerCase().replace(/\.+$/, '');
}

export function certificateTrustKey(
  host: string,
  fingerprint: string,
): string | null {
  const name = trustHost(host);
  return name === null ? null : `${name} ${fingerprint}`;
}

export function certificateFitsHost(
  pem: string,
  host: string,
  now: number,
): boolean {
  let certificate: X509Certificate;
  try {
    certificate = new X509Certificate(pem);
  } catch {
    return false;
  }
  const from = Date.parse(certificate.validFrom);
  const to = Date.parse(certificate.validTo);
  if (!(now >= from && now <= to)) return false;
  const bare = (
    host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  )
    .toLowerCase()
    .replace(/\.+$/, '');
  return isIP(bare) === 0
    ? certificate.checkHost(bare, { subject: 'never' }) !== undefined
    : certificate.checkIP(bare) !== undefined;
}

export function previewCertificateVerdict(
  request: {
    hostname: string;
    errorCode: number;
    certificate: { fingerprint: string; data: string };
  },
  trusted: ReadonlySet<string>,
  now: number,
): 0 | -3 {
  if (request.errorCode !== CERT_AUTHORITY_INVALID) return -3;
  const key = certificateTrustKey(
    request.hostname,
    request.certificate.fingerprint,
  );
  if (key === null || !trusted.has(key)) return -3;
  return certificateFitsHost(request.certificate.data, request.hostname, now)
    ? 0
    : -3;
}

export interface CertificatePromptTarget {
  url: string;
  origin: string;
  host: string;
}

export function certificatePromptTarget(details: {
  url: string;
  error: string;
  isMainFrame: boolean;
}): CertificatePromptTarget | null {
  if (!details.isMainFrame) return null;
  if (details.error !== 'net::ERR_CERT_AUTHORITY_INVALID') return null;
  let url: URL;
  try {
    url = new URL(details.url);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (!allowPreviewMainFrame(url.href)) return null;
  const host = trustHost(url.hostname);
  if (host === null) return null;
  return { url: url.href, origin: url.origin, host };
}

export function fingerprintHex(fingerprint: string): string | null {
  const encoded = /^sha256\/([A-Za-z0-9+/]{43}=)$/.exec(fingerprint)?.[1];
  if (encoded === undefined) return null;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== 32) return null;
  return Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0').toUpperCase(),
  ).join(':');
}
