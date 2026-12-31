import { isDesktopSignInProviderId } from '@canopy/protocol/canopy-server/desktop-sign-in';
import type { CanopyCloudSignInRequest } from '@canopy/desktop-shared/types';
import { isRecord } from '../lib/type-guards';

// Bounds match the server's own schemas (CAN-10018); anything longer could
// never succeed there, so it is refused before any network call.
const MAX_EMAIL_LENGTH = 256;
const MAX_PASSWORD_LENGTH = 128;
const MAX_CODE_LENGTH = 64;

function readBounded(
  record: Record<string, unknown>,
  key: string,
  maxLength: number,
): string {
  const value = record[key];
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength
  ) {
    throw new Error('Invalid sign-in request.');
  }
  return value;
}

/** Validates an account screen step arriving over IPC from the renderer. */
export function parseCanopyCloudSignInRequest(
  value: unknown,
): CanopyCloudSignInRequest {
  if (!isRecord(value)) throw new Error('Invalid sign-in request.');
  const email = (): string =>
    readBounded(value, 'email', MAX_EMAIL_LENGTH).trim();
  const password = (): string =>
    readBounded(value, 'password', MAX_PASSWORD_LENGTH);
  const code = (): string => readBounded(value, 'code', MAX_CODE_LENGTH).trim();
  switch (value.method) {
    case 'browser':
      return { method: 'browser' };
    case 'provider':
      if (!isDesktopSignInProviderId(value.provider)) {
        throw new Error('Invalid sign-in request.');
      }
      return { method: 'provider', provider: value.provider };
    case 'email-sign-in':
      return { method: 'email-sign-in', email: email(), password: password() };
    case 'email-sign-up':
      return { method: 'email-sign-up', email: email(), password: password() };
    case 'email-verify':
      return { method: 'email-verify', email: email(), code: code() };
    case 'email-request-reset':
      return { method: 'email-request-reset', email: email() };
    case 'email-reset':
      return {
        method: 'email-reset',
        email: email(),
        code: code(),
        password: password(),
      };
    case 'two-factor':
      return { method: 'two-factor', code: code() };
    default:
      throw new Error('Invalid sign-in request.');
  }
}
