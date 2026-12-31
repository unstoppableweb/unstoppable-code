import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { isDeviceId } from '@canopy/protocol/device-relay';
import { pairedLoopbackHost } from './destination';
import { allowPreviewMainFrame } from './request-origin';

/**
 * Trusting a paired computer's self-signed localhost certificate in its
 * preview tabs (CAN-8745; docs/remote-control-protocol.md "Self-signed
 * certificates in a preview tab"; security note on CAN-8745).
 *
 * Electron caches a partition's certificate verdicts for the partition's
 * life, the rejects given before the person decides as well as the accepts,
 * and nothing clears them (spike on CAN-8745). So a partition's trust is
 * fixed when it is made: a person's grant makes a new partition, a
 * generation, that trusts one more certificate, and the old one is retired.
 */

/** Generations per paired computer per app run; Electron frees none. */
export const PREVIEW_PARTITION_GENERATIONS = 8;

const PARTITION_NAME =
  /^canopy-browser-remote-([A-Za-z0-9_-]{22})-(0|[1-9]\d*)$/;

/** The partition name of `deviceId`'s preview tabs in `generation`. */
export function previewPartitionName(
  deviceId: string,
  generation: number,
): string {
  if (!isDeviceId(deviceId)) throw new Error('Invalid device ID.');
  if (!isGeneration(generation))
    throw new Error('Invalid preview partition generation.');
  return `canopy-browser-remote-${deviceId}-${String(generation)}`;
}

/**
 * The paired computer and generation a preview partition's name stands
 * for, or null for any other name. The one parser of these names.
 */
export function parsePreviewPartitionName(
  name: string,
): { deviceId: string; generation: number } | null {
  const match = PARTITION_NAME.exec(name);
  if (!match) return null;
  const deviceId = match[1];
  const generation = Number(match[2]);
  if (!isDeviceId(deviceId) || !isGeneration(generation)) return null;
  return { deviceId, generation };
}

function isGeneration(value: number): boolean {
  return (
    Number.isInteger(value) &&
    value >= 0 &&
    value < PREVIEW_PARTITION_GENERATIONS
  );
}

/** Chromium's `ERR_CERT_AUTHORITY_INVALID`: an issuer this computer doesn't trust. */
const CERT_AUTHORITY_INVALID = -202;

/**
 * A host as both the certificate check and a URL name it: no IPv6
 * brackets, lower case, no trailing dot. Null unless it is the paired
 * computer's loopback.
 */
function trustHost(host: string): string | null {
  if (pairedLoopbackHost(host) === null) return null;
  const bare =
    host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return bare.toLowerCase().replace(/\.+$/, '');
}

/** What a partition trusts: one certificate, for one loopback host name. */
export function certificateTrustKey(
  host: string,
  fingerprint: string,
): string | null {
  const name = trustHost(host);
  return name === null ? null : `${name} ${fingerprint}`;
}

/**
 * Whether a certificate (`pem`) names `host` and is valid at `now`.
 * Chromium reports a self-signed certificate's untrusted issuer even when
 * its name or dates are wrong too (two-desktop run on CAN-8745), so the
 * name and dates are checked here.
 */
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
    ? // Chromium requires a SAN; the subject's common name never counts.
      certificate.checkHost(bare, { subject: 'never' }) !== undefined
    : certificate.checkIP(bare) !== undefined;
}

/**
 * A preview partition's verdict on one certificate: `0` (trusted) only for
 * a certificate it was made trusting, on the paired computer's loopback,
 * that names the host and is in date, and whose only reported fault is its
 * issuer; otherwise `-3`, Chromium's own verdict.
 */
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

/** The page a certificate prompt is about. */
export interface CertificatePromptTarget {
  /** The address the tab was loading, which it reopens at once trusted. */
  url: string;
  origin: string;
  host: string;
}

/**
 * Whether a preview tab's certificate error may prompt: only its own page
 * (the main frame), only a page the tab may load at all, only the paired
 * computer's loopback over https, and only an untrusted issuer. A name
 * mismatch, an expired certificate or any other error shows Chromium's
 * error, with no prompt.
 */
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

/**
 * A SHA-256 fingerprint as Electron gives it (`sha256/<base64>`) in the
 * colon-separated hex people compare, or null for any other form.
 */
export function fingerprintHex(fingerprint: string): string | null {
  const encoded = /^sha256\/([A-Za-z0-9+/]{43}=)$/.exec(fingerprint)?.[1];
  if (encoded === undefined) return null;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== 32) return null;
  return Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0').toUpperCase(),
  ).join(':');
}
