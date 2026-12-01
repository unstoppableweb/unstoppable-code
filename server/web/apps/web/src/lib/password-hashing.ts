import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import argon2 from 'argon2';

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 2 ** 15,
  timeCost: 3,
  parallelism: 2,
  hashLength: 32,
} satisfies argon2.Options & { raw?: false };
const ARGON2_SALT_LENGTH = 32;

export class PasswordPepperMissingError extends Error {
  constructor() {
    super('Password hashing is unavailable');
    this.name = 'PasswordPepperMissingError';
  }
}

function passwordInput(password: string): string {
  const pepper = process.env.AUTH_PASSWORD_PEPPER;
  if (!pepper) {
    if (process.env.NODE_ENV === 'production') {
      throw new PasswordPepperMissingError();
    }
    return password;
  }
  return createHmac('sha512', pepper)
    .update(password, 'utf8')
    .digest('base64url');
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(passwordInput(password), {
    ...ARGON2_OPTIONS,
    salt: randomBytes(ARGON2_SALT_LENGTH),
  });
}

export async function verifyPassword({
  hash,
  password,
}: {
  hash: string;
  password: string;
}): Promise<boolean> {
  // Configuration errors must escape the invalid-hash catch below.
  const input = passwordInput(password);
  try {
    // Better Auth's original scrypt format predates our peppered Argon2
    // writer. Successful proof is upgraded with a compare-and-swap at signin.
    if (/^[a-f0-9]{32}:[a-f0-9]{128}$/i.test(hash)) {
      const [salt, expected] = hash.split(':');
      const derived = await new Promise<Buffer>((resolve, reject) => {
        scrypt(
          password.normalize('NFKC'),
          salt,
          64,
          { N: 16384, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 },
          (error, key) => {
            if (error) reject(error);
            else resolve(key);
          },
        );
      });
      return timingSafeEqual(derived, Buffer.from(expected, 'hex'));
    }
    return await argon2.verify(hash, input);
  } catch {
    return false;
  }
}

export function needsPasswordRehash(hash: string): boolean {
  return (
    !hash.startsWith('$argon2id$') ||
    argon2.needsRehash(hash, {
      memoryCost: ARGON2_OPTIONS.memoryCost,
      timeCost: ARGON2_OPTIONS.timeCost,
      parallelism: ARGON2_OPTIONS.parallelism,
    })
  );
}
