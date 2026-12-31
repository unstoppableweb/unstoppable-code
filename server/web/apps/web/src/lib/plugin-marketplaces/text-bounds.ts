export function truncateUnicode(value: string, maxCharacters: number): string {
  return Array.from(value).slice(0, maxCharacters).join('');
}
