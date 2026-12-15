/**
 * The local (Kokoro) voice's readings of symbols it misreads, as words. Pure,
 * so tests import it without the speech runtime.
 *
 * `speakable()` (core-runtime) strips markup and turns pauses into commas for
 * every voice; these rewrites apply only to phrases the speech worker speaks
 * with the local voice and that ask for them (`speak.kokoroReadings`, set by
 * voice calls and voice mode). Read aloud never asked for them, so its local
 * audio is unchanged, and the paid cloud voice reads the text as written.
 */

/** Minutes as said aloud: `:00` is silent, `:05` is "oh 5". */
function spokenMinutes(minutes: string): string {
  if (minutes === '00') return '';
  return minutes.startsWith('0') ? ` oh ${minutes.slice(1)}` : ` ${minutes}`;
}

/** `text` (already `speakable()`) with the local voice's readings applied. */
export function kokoroReadings(text: string): string {
  return (
    text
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
      // The same cleanup `speakable()` ends with, for what the rewrites left.
      .replace(/\s*,(?:\s*,)+/gu, ',')
      .replace(/,\s*([.!?])/gu, '$1')
      .replace(/\s+/gu, ' ')
      .replace(/^[\s,]+|[\s,]+$/gu, '')
  );
}
