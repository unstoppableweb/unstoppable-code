import { createHmac, timingSafeEqual } from 'node:crypto';
import { getSigningSecrets } from '@/lib/two-factor-session';

export const GITHUB_SETUP_STATE_TTL_MS = 10 * 60 * 1000;

export const GITHUB_SETUP_STATE_TTL_SECONDS = Math.floor(
  GITHUB_SETUP_STATE_TTL_MS / 1000,
);

function encodePayload(payload: object): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function sign(encodedPayload: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(encodedPayload, 'utf8')
    .digest('base64url');
}

export function constantTimeEqual(a: string, b: string): boolean {
  const aBuffer = Buffer.from(a);
  const bBuffer = Buffer.from(b);
  return aBuffer.length === bBuffer.length && timingSafeEqual(aBuffer, bBuffer);
}

export function signGitHubSetupState(payload: object): string | null {
  const secret = getSigningSecrets()[0];
  if (!secret) {
    return null;
  }
  const encoded = encodePayload(payload);
  return `${encoded}.${sign(encoded, secret)}`;
}

export function readSignedGitHubSetupState(
  state: string,
): { payload: unknown } | null {
  const [encoded, signature, extra] = state.split('.');
  if (!encoded || !signature || extra !== undefined) {
    return null;
  }
  const signatureValid = getSigningSecrets().some((secret) =>
    constantTimeEqual(signature, sign(encoded, secret)),
  );
  if (!signatureValid) {
    return null;
  }
  try {
    const payload: unknown = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    );
    return { payload };
  } catch {
    return null;
  }
}

export function isGitHubSetupStateWithinTtl(
  createdAt: string,
  nowMs: number = Date.now(),
): boolean {
  const createdAtMs = Date.parse(createdAt);
  return (
    Number.isFinite(createdAtMs) &&
    nowMs - createdAtMs <= GITHUB_SETUP_STATE_TTL_MS
  );
}

export function serializeGitHubSetupNonceCookie(input: {
  name: string;
  value: string;
  maxAgeSeconds: number;
  secure: boolean;
}): string {
  const attributes = [
    `${input.name}=${input.value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${input.maxAgeSeconds}`,
  ];
  if (input.secure) {
    attributes.push('Secure');
  }
  return attributes.join('; ');
}
