export const JSON_START = /^\s*[{[]/;
const JSON_TOKEN = /"(?:[^"\\]|\\[\s\S])*"|[{}[\],:]|[^\s"{}[\],:]+/g;
const STRING_UNIT = /\\u[\da-fA-F]{4}|\\[\s\S]|[^\\]/g;
const NUMBER_START = /^[-\d]/;
const WRITTEN = -1;
const MIXED = -2;

export interface TextPart {
  readonly text: string;
  readonly isValue: boolean;
}

interface SourcedText {
  readonly text: string;
  readonly sources: readonly number[];
}

interface NameCopy {
  readonly owner: number;
  readonly isOverride: boolean;
}

interface Level {
  readonly isObject: boolean;
  readonly opener: number;
  readonly names: Map<string, NameCopy>;
  nameSource: number;
  isNameNext: boolean;
  adder?: number;
}

export function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function isJsonData(text: string): boolean {
  return JSON_START.test(text) && isJson(text);
}

function sourceOf(
  { sources }: SourcedText,
  start: number,
  end: number,
): number {
  const first = sources[start] ?? WRITTEN;
  for (let index = start + 1; index < end; index += 1)
    if (sources[index] !== first) return MIXED;
  return first;
}

function unescapeSourced(
  whole: SourcedText,
  start: number,
  end: number,
): SourcedText {
  const units = Array.from(
    whole.text.slice(start, end).matchAll(STRING_UNIT),
    ({ 0: unit, index }) => ({
      text: unit.startsWith('\\') ? String(JSON.parse(`"${unit}"`)) : unit,
      source: sourceOf(whole, start + index, start + index + unit.length),
    }),
  );
  return {
    text: units.map(({ text }) => text).join(''),
    sources: units.map(({ source }) => source),
  };
}

function keepsNames(level: Level | undefined): boolean {
  return Array.from(level?.names.values() ?? []).every(
    ({ isOverride }) => !isOverride,
  );
}

function keepsPlaces(whole: SourcedText): boolean {
  const { text, sources } = whole;
  const levels: Level[] = [];
  let previous = { text: '', end: 0 };
  for (const { 0: token, index: start } of text.matchAll(JSON_TOKEN)) {
    const end = start + token.length;
    const source = sources[start] ?? WRITTEN;
    const level = levels[levels.length - 1];
    if (token === '{' || token === '[') {
      levels.push({
        isObject: token === '{',
        opener: source,
        names: new Map(),
        nameSource: WRITTEN,
        isNameNext: token === '{',
      });
    } else if (token === '}' || token === ']') {
      levels.pop();
      if (token === '}' && source !== WRITTEN && level?.opener !== source)
        return false;
      if (!keepsNames(level)) return false;
    } else if (token === ',' && level?.isObject) {
      const isInValuePlace =
        source !== WRITTEN &&
        source !== level.nameSource &&
        (sources[previous.end - 1] === source ||
          (NUMBER_START.test(previous.text) &&
            !sources.slice(previous.end, start).includes(WRITTEN)));
      level.adder = isInValuePlace ? source : undefined;
      level.isNameNext = true;
    } else if (token.startsWith('"')) {
      const owner = sourceOf(whole, start, end);
      if (level?.isNameNext) {
        const name = String(JSON.parse(token));
        const earlier = level.names.get(name);
        const isOverride =
          earlier !== undefined &&
          owner !== WRITTEN &&
          (owner === MIXED || owner !== earlier.owner || earlier.isOverride);
        if (level.adder === source) return false;
        level.names.set(name, { owner, isOverride });
        level.nameSource = owner;
        level.isNameNext = false;
      } else if (owner === MIXED) {
        const inside = unescapeSourced(whole, start + 1, end - 1);
        if (isJsonData(inside.text) && !keepsPlaces(inside)) return false;
      }
    }
    previous = { text: token, end };
  }
  return levels.every(keepsNames);
}

export function keepsWrittenSettings(parts: readonly TextPart[]): boolean {
  return keepsPlaces({
    text: parts.map(({ text }) => text).join(''),
    sources: parts.flatMap(({ text, isValue }, index) =>
      Array.from({ length: text.length }, () => (isValue ? index : WRITTEN)),
    ),
  });
}
