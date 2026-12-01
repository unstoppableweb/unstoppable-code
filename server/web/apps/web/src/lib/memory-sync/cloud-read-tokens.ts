import 'server-only';
import { z } from 'zod';
import { decryptSecret, encryptSecret } from '@/lib/crypto/envelope-encryption';
import { refuse } from '@/lib/web-core/operations';

const RowId = z.string().regex(/^[1-9][0-9]{0,19}$/);
const Base = z.object({ expires: z.number().int() });
export const SearchToken = Base.extend({
  kind: z.literal('search'),
  binding: z.string().length(64),
  step: z.number().int().min(0).max(5),
  after: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
});
export const ReadToken = Base.extend({
  kind: z.literal('read'),
  binding: z.string().length(64),
  offset: z
    .number()
    .int()
    .min(0)
    .max(512 * 1024),
});

export const EntryToken = Base.extend({
  kind: z.literal('entry'),
  scope: z.string().uuid(),
  source: z.enum(['document', 'note']),
  id: RowId,
});
/** No plaintext query, path, body, or searchable index is persisted. */
export function sealReadToken(value: object, owner: string): string {
  const sealed = encryptSecret(
    JSON.stringify(value),
    `cloud-memory-read:${owner}`,
  );
  return `${sealed.keyVersion}.${Buffer.from(sealed.envelope, 'base64').toString('base64url')}`;
}

export function openReadToken<S extends z.ZodType<{ expires: number }>>(
  schema: S,
  value: string,
  owner: string,
  maxLength = 4096,
): z.output<S> {
  try {
    if (value.length > maxLength) throw new Error('length');
    const [version, encoded, extra] = value.split('.');
    if (!version || !encoded || extra !== undefined) throw new Error('format');
    const opened = decryptSecret(
      Buffer.from(encoded, 'base64url').toString('base64'),
      version,
      `cloud-memory-read:${owner}`,
    );
    const token = schema.parse(JSON.parse(opened));
    if (token.expires < Date.now()) throw new Error('expired');
    return token;
  } catch {
    throw refuse(
      'invalid_argument',
      'The memory key or cursor is invalid or expired. Search again.',
    );
  }
}
