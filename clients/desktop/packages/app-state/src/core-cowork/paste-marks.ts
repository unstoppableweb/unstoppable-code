const PASTE_MARKS = ['\u001b[200~', '\u001b[201~'] as const;

export function beforePasteMark(text: string, end: number): number {
  for (const mark of PASTE_MARKS) {
    const from = Math.max(0, end - mark.length + 1);
    const at = text.slice(from, end + mark.length - 1).indexOf(mark);
    if (at !== -1) return from + at;
  }
  return end;
}
