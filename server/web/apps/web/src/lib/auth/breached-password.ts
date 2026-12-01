import { PASSWORD_COMPROMISED_MESSAGE } from '@/lib/email-auth-contracts';
import { createHash } from 'node:crypto';
import { APIError } from 'better-auth/api';
import { isBreachedPasswordCheckEnabled } from '@/lib/auth/breached-password-policy';
import { loggerFor } from '@/lib/logger';

const log = loggerFor('password-policy');

/** Only the k-anonymous prefix leaves this process. Never log request data. */
export async function assertPasswordNotBreached(
  password: string,
): Promise<void> {
  if (!isBreachedPasswordCheckEnabled()) return;
  const digest = createHash('sha1')
    .update(password, 'utf8')
    .digest('hex')
    .toUpperCase();
  let compromised = false;
  try {
    const base = new URL(
      process.env.PWNED_PASSWORDS_API_URL ||
        'https://api.pwnedpasswords.com/range/',
    );
    if (process.env.NODE_ENV === 'production' && base.protocol !== 'https:') {
      throw new Error('Invalid password-check configuration');
    }
    const response = await fetch(
      new URL(
        digest.slice(0, 5),
        base.href.endsWith('/') ? base : `${base.href}/`,
      ),
      {
        headers: { 'Add-Padding': 'true' },
        signal: AbortSignal.timeout(2000),
        cache: 'no-store',
      },
    );
    if (!response.ok) throw new Error('Password check unavailable');
    const text = await response.text();
    if (text.length > 2_000_000)
      throw new Error('Invalid password-check response');
    const lines = text.trim().split(/\r?\n/);
    if (
      !lines.length ||
      lines.some((line) => !/^[A-Fa-f0-9]{35}:[0-9]+$/.test(line))
    ) {
      throw new Error('Invalid password-check response');
    }
    compromised = lines.some((line) => {
      const [suffix, count] = line.split(':');
      return suffix.toUpperCase() === digest.slice(5) && Number(count) > 0;
    });
  } catch {
    log.warn('breached_password_check_unavailable');
    return;
  }
  if (compromised) {
    throw new APIError('BAD_REQUEST', {
      code: 'PASSWORD_COMPROMISED',
      message: PASSWORD_COMPROMISED_MESSAGE,
    });
  }
}
