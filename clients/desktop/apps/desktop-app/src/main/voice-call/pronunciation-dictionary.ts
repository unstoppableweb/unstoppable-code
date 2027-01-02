export const PRONUNCIATION_DICTIONARY = 'en_us/dict_filtered_heteronyms.tsv';

const STRESS = /[ˈˌ]/gu;

const DROPPED_ENDINGS = new Set(['t', 'd', 'ts']);

export function preferredReading(
  word: string,
  readings: readonly string[],
): number | null {
  const [first] = readings;
  if (first === undefined) return null;
  const sounds = first.replace(STRESS, '');
  const fuller = readings.findIndex((reading) => {
    const other = reading.replace(STRESS, '');
    return (
      other.startsWith(sounds) &&
      DROPPED_ENDINGS.has(other.slice(sounds.length))
    );
  });
  if (fuller > 0) return fuller;
  if (word.includes("'") && !/ˈ/u.test(first)) {
    const same = readings.findIndex(
      (reading) => /ˈ/u.test(reading) && reading.replace(STRESS, '') === sounds,
    );
    if (same > 0) return same;
    const stressed = readings.findIndex((reading) => /ˈ/u.test(reading));
    if (stressed > 0) return stressed;
  }
  return null;
}

export function preferCarefulReadings(dictionary: string): string {
  const lines = dictionary.split('\n');
  let start = 0;
  while (start < lines.length) {
    const word = wordOf(lines[start]);
    let end = start + 1;
    while (end < lines.length && word !== null && wordOf(lines[end]) === word)
      end += 1;
    if (word !== null && end - start > 1) {
      const run = lines.slice(start, end);
      const chosen = preferredReading(
        word,
        run.map((line) => line.slice(word.length + 1)),
      );
      const line = chosen === null ? undefined : run[chosen];
      if (line !== undefined) {
        lines.splice(start, run.length, line);
        end = start + 1;
      }
    }
    start = end;
  }
  return lines.join('\n');
}

function wordOf(line: string | undefined): string | null {
  if (line === undefined) return null;
  const tab = line.indexOf('\t');
  return tab > 0 ? line.slice(0, tab) : null;
}

export function withCarefulReadings(
  assets: Map<string, Uint8Array>,
): Map<string, Uint8Array> {
  const dictionary = assets.get(PRONUNCIATION_DICTIONARY);
  if (!dictionary) return assets;
  const adjusted = preferCarefulReadings(new TextDecoder().decode(dictionary));
  return new Map(assets).set(
    PRONUNCIATION_DICTIONARY,
    new TextEncoder().encode(adjusted),
  );
}
