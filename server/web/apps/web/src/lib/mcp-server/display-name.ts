/**
 * A stored name made safe to show on the confirmation page and in tool text:
 * NFKC, no control, format or surrogate characters, collapsed spaces, at most
 * 200 characters.
 */
export function safeDisplayName(value: string): string {
  return [
    ...value
      .normalize('NFKC')
      .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  ]
    .slice(0, 200)
    .join('');
}
