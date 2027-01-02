import {
  isBoundedCanopyJsonValue,
  type CanopyJsonValue,
} from '@canopy/protocol/canopy-core';

const FREE_TEXT_KEYS: ReadonlySet<string> = new Set([
  'description',
  'error',
  'installError',
]);
const SHORTENED_TEXT_LENGTH = 2_000;
const SHORTENED_TEXT_MARK = '… (shortened)';

type JsonRecord = Record<string, CanopyJsonValue>;

function isJsonRecord(value: CanopyJsonValue): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function shortenText(text: string): string {
  if (text.length <= SHORTENED_TEXT_LENGTH) return text;
  const kept = text
    .slice(0, SHORTENED_TEXT_LENGTH - SHORTENED_TEXT_MARK.length)
    .replace(/[\uD800-\uDBFF]$/, '');
  return kept + SHORTENED_TEXT_MARK;
}

function shortenFreeText(key: string, value: CanopyJsonValue): CanopyJsonValue {
  if (typeof value === 'string') {
    return FREE_TEXT_KEYS.has(key) ? shortenText(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => shortenFreeText('', entry));
  }
  if (!isJsonRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, entry]) => [
      name,
      shortenFreeText(name, entry),
    ]),
  );
}

function omitDetails(record: JsonRecord): JsonRecord {
  return Object.fromEntries(
    Object.entries(record).filter(([name]) => name !== 'details'),
  );
}

function omitFacetDetails(facets: JsonRecord): JsonRecord {
  return Object.fromEntries(
    Object.entries(facets).map(([name, facet]) => [
      name,
      isJsonRecord(facet) ? omitDetails(facet) : facet,
    ]),
  );
}

export function fitPortableRecord(record: JsonRecord): JsonRecord {
  const fitted: JsonRecord = {};
  for (const [key, value] of Object.entries(record)) {
    if (isBoundedCanopyJsonValue(value)) {
      fitted[key] = value;
      continue;
    }
    const shortened = shortenFreeText(key, value);
    if (isBoundedCanopyJsonValue(shortened)) {
      fitted[key] = shortened;
      continue;
    }
    if (key === 'details') continue;
    if (key === 'facets' && isJsonRecord(shortened)) {
      const facets = omitFacetDetails(shortened);
      if (isBoundedCanopyJsonValue(facets)) {
        fitted[key] = facets;
        continue;
      }
    }
    throw new Error('A plugin catalog field does not fit the read contract.');
  }
  return fitted;
}
