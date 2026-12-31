import { createHmac, timingSafeEqual } from 'node:crypto';
import type { z } from 'zod';

export interface SignedTokenOptions<TPayload extends { exp: number }> {
  readonly context: string;
  readonly schema: z.ZodType<TPayload>;
  readonly ttlSeconds: number;
  readonly purpose: string;
}

type SigningEnv = Record<string, string | undefined>;

function signingSecrets(env: SigningEnv, purpose: string): string[] {
  const rotated = (env.BETTER_AUTH_SECRETS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .map((entry) => {
      const separator = entry.indexOf(':');
      return separator === -1 ? '' : entry.slice(separator + 1).trim();
    })
    .filter(Boolean);
  const legacy = env.BETTER_AUTH_SECRET?.trim();
  if (legacy) rotated.push(legacy);
  if (rotated.length === 0)
    throw new Error(`BETTER_AUTH_SECRET is required for ${purpose}`);
  return rotated;
}

function signBody(context: string, body: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(`${context}.${body}`).digest();
}

export function createSignedToken<TPayload extends { exp: number }>(
  options: SignedTokenOptions<TPayload>,
  claims: Omit<TPayload, 'exp'>,
  env: SigningEnv = process.env,
  now: Date = new Date(),
): string {
  const payload = options.schema.parse({
    ...claims,
    exp: Math.floor(now.getTime() / 1000) + options.ttlSeconds,
  });
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = signBody(
    options.context,
    body,
    signingSecrets(env, options.purpose)[0],
  ).toString('base64url');
  return `${body}.${signature}`;
}

export function verifySignedToken<TPayload extends { exp: number }>(
  options: SignedTokenOptions<TPayload>,
  token: string,
  env: SigningEnv = process.env,
  now: Date = new Date(),
): TPayload | null {
  const [body, signature, extra] = token.split('.');
  if (!body || !signature || extra !== undefined) return null;
  let actual: Buffer;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  const matched = signingSecrets(env, options.purpose).some((candidate) => {
    const expected = signBody(options.context, body, candidate);
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    );
  });
  if (!matched) return null;
  let payload: TPayload;
  try {
    payload = options.schema.parse(
      JSON.parse(Buffer.from(body, 'base64url').toString('utf8')),
    );
  } catch {
    return null;
  }
  if (payload.exp * 1000 <= now.getTime()) return null;
  return payload;
}
