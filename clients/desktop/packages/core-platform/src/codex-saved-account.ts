import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function subjectOf(token: unknown): unknown {
  if (typeof token !== 'string') return null;
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
    );
    return recordOf(claims).sub ?? null;
  } catch {
    return null;
  }
}

export async function readCodexSavedAccount(
  home: string | null,
): Promise<string | null | undefined> {
  if (home === null) return undefined;
  let text: string;
  try {
    text = await readFile(join(home, 'auth.json'), 'utf8');
  } catch (error) {
    return Reflect.get(Object(error), 'code') === 'ENOENT' ? null : undefined;
  }
  let saved: Record<string, unknown>;
  try {
    saved = recordOf(JSON.parse(text));
  } catch {
    return undefined;
  }
  const tokens = recordOf(saved.tokens);
  const names = [
    saved.OPENAI_API_KEY ?? null,
    tokens.account_id ?? null,
    subjectOf(tokens.id_token),
  ];
  return names.every((name) => name === null)
    ? null
    : createHash('sha256').update(JSON.stringify(names)).digest('hex');
}
