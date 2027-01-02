import { createHash } from 'node:crypto';

export function fingerprintW5File(contents: string | null): string | null {
  return contents === null
    ? null
    : createHash('sha256').update(contents, 'utf8').digest('hex');
}
