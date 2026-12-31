import { LEDGER_LIMITS } from './limits';
import { LedgerDisplayNameSchema } from './schemas';

function replaceControlCharacters(value: string): string {
  let result = '';
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    result +=
      codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)
        ? ' '
        : character;
  }
  return result;
}

export function toLedgerDisplayName(value: string, fallback: string): string {
  const singleLine = replaceControlCharacters(value).replace(/\s+/g, ' ');
  const bounded = Array.from(singleLine.trim())
    .slice(0, LEDGER_LIMITS.displayNameMaxCodePoints)
    .join('')
    .trim();
  return LedgerDisplayNameSchema.safeParse(bounded).success
    ? bounded
    : fallback;
}
