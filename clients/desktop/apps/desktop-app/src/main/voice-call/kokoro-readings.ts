function spokenMinutes(minutes: string): string {
  if (minutes === '00') return '';
  return minutes.startsWith('0') ? ` oh ${minutes.slice(1)}` : ` ${minutes}`;
}

export function kokoroReadings(text: string): string {
  return text
    .replace(/\s*&\s*/gu, ' and ')
    .replace(/(\d)\s*%/gu, '$1 percent')
    .replace(/\$(\d[\d,]*(?:\.\d+)?)/gu, '$1 dollars')
    .replace(
      /\b(\d{1,2}):(\d{2})\b/gu,
      (_, hours: string, minutes: string) =>
        `${hours}${spokenMinutes(minutes)}`,
    )
    .replace(/\b(\p{L}+)\/(\p{L}+)\b/gu, '$1 $2')
    .replace(/\be\.g\.(?=\s|$)/giu, 'for example')
    .replace(/\bi\.e\.(?=\s|$)/giu, 'that is')
    .replace(/\s*,(?:\s*,)+/gu, ',')
    .replace(/,\s*([.!?])/gu, '$1')
    .replace(/\s+/gu, ' ')
    .replace(/^[\s,]+|[\s,]+$/gu, '');
}
