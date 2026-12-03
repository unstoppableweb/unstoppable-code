/**
 * Moonshine's English pronunciation dictionary, adjusted before the speech
 * engine reads it. The dictionary lists some words more than once, casual
 * readings among them, and whatever their order the engine says the casual
 * one: "don't" without its t, "haven't" as "haven", "around" without its
 * d, "requests" as "requess", and "I'm" as "um". This keeps only the
 * careful reading of those words, so every reply, in every voice, says the
 * whole word. The pinned file on disk is unchanged; only the copy handed to
 * the engine is adjusted, and every other word keeps all its readings.
 */

/** The dictionary file the engine reads, by its manifest name. */
export const PRONUNCIATION_DICTIONARY = 'en_us/dict_filtered_heteronyms.tsv';

/** The stress marks, which don't change which sounds a reading has. */
const STRESS = /[ˈˌ]/gu;

/** Final sounds the dictionary's casual readings drop. */
const DROPPED_ENDINGS = new Set(['t', 'd', 'ts']);

/**
 * The index in `readings` of the one reading `word` should keep, or null to
 * keep them all. A word keeps one reading when its first is a casual form
 * of another: the same sounds without a final t, d or ts ("don't",
 * "around", "requests"), or a contraction said with no stress at all ("I'm"
 * as "um", "isn't", "it's"), which keeps a stressed reading with the same
 * sounds when there is one. Unstressed function words such as "was" and
 * "than" keep every reading, since that is how they sound in a sentence.
 * A casual reading whose vowels differ from every careful one stays, such
 * as "economists" said "economiss".
 */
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

/**
 * `dictionary` (one `word<TAB>reading` per line, a word's readings on
 * consecutive lines) with only the preferred reading of each word that has
 * one, and every line of the other words.
 */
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

/** `assets` with the dictionary, when present, adjusted. */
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
