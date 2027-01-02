import {
  CREDENTIAL_HEADER_NAMES,
  findSecretSpans,
  LATER_PLACEHOLDER_SOURCE,
  redactSecrets,
  SECRET_ASSIGNMENT_KEYS_SOURCE as KEYS,
} from './index';
import { hidePrefixedValues } from './prefixed-names';

export const JSON_REDACTION_PLACEHOLDER = '<redacted>';

const HEADERS = `(?:${CREDENTIAL_HEADER_NAMES.join('|')})`;
const OWN_PLACEHOLDERS = `(?:${LATER_PLACEHOLDER_SOURCE})`;

function ending(source: string): RegExp {
  return new RegExp(`(?:${source})$`, 'i');
}

const SECRET_KEY = ending(`${KEYS}|^${HEADERS}`);
const NOT_SECRET = /^(?:<[A-Za-z_-]+>)*$/;
const NOT_SECRET_UPLOAD = ending(
  `^(?:(?:(?:Bearer|Basic|token) )?(?:${OWN_PLACEHOLDERS}|<redacted-(?:token|jwt|aws-key|private-key)>)+)?`,
);

const MAX_NESTED_LEVELS = 10;
const NESTED_GROWTH_FLOOR = 1024;

interface Upload {
  readonly level: number;
  readonly growth: { left: number };
}

export function redactToolCallInputText(text: string): string {
  const spans = findSecretSpans(text);
  if (spans.length === 0) return text;
  let result = '';
  let cursor = 0;
  for (const { start, end } of spans) {
    result += text.slice(cursor, start) + JSON_REDACTION_PLACEHOLDER;
    cursor = end;
  }
  return result + text.slice(cursor);
}

function isSecretValue(value: unknown, upload = false): boolean {
  if (typeof value === 'string')
    return !(upload ? NOT_SECRET_UPLOAD : NOT_SECRET).test(value);
  return typeof value === 'number' || Object.keys(value ?? {}).length > 0;
}

function redactJson(value: unknown, key?: string, upload?: Upload): unknown {
  if (
    key !== undefined &&
    SECRET_KEY.test(key) &&
    isSecretValue(value, upload !== undefined)
  )
    return JSON_REDACTION_PLACEHOLDER;
  if (typeof value === 'string')
    return upload
      ? redactNestedString(value, upload)
      : redactToolCallInputText(value);
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value))
    return value.map((item: unknown) => redactJson(item, undefined, upload));
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [
      upload ? redactNestedString(name, upload) : name,
      redactJson(item, name, upload),
    ]),
  );
}

const JSON_START =
  /^[ \t\n\r]*(?:"|\{[ \t\n\r]*["}]|\[[ \t\n\r]*[\][{"\-0-9tfn])/;

function parseStructured(input: string, strings: boolean): unknown {
  if (!JSON_START.test(input)) return undefined;
  const text = input.trim();
  const ends = text.charAt(0) + text.slice(-1);
  if (ends !== '{}' && ends !== '[]' && !(strings && ends === '""'))
    return undefined;
  try {
    return JSON.parse(input);
  } catch {
    return undefined;
  }
}

function countQuotes(json: string): number {
  return json.replace(/\\./g, '').split('"').length;
}

function redactParsed(input: string, parsed: unknown, upload?: Upload): string {
  if (upload !== undefined && upload.level > MAX_NESTED_LEVELS)
    return JSON.stringify(JSON_REDACTION_PLACEHOLDER);
  try {
    const before = JSON.stringify(parsed);
    const droppedKey =
      upload !== undefined &&
      before !== input &&
      countQuotes(before) !== countQuotes(input);
    const output = JSON.stringify(redactJson(parsed, undefined, upload));
    return output === before && !droppedKey ? input : output;
  } catch (error) {
    if (error instanceof RangeError)
      return JSON.stringify(JSON_REDACTION_PLACEHOLDER);
    throw error;
  }
}

export function redactToolCallInput(input: string): string {
  const parsed = parseStructured(input, false);
  return parsed === undefined
    ? redactToolCallInputText(input)
    : redactParsed(input, parsed);
}

function redactNestedJson(input: string, upload: Upload): string {
  const parsed = parseStructured(input, true);
  if (parsed !== undefined) return redactParsed(input, parsed, upload);
  return input.includes('\n')
    ? redactLines(input, upload)
    : hideEscapesInLogins(redactSecrets(input));
}

function redactNestedString(input: string, upload: Upload): string {
  const { growth, level } = upload;
  const before = growth.left;
  const output = redactNestedJson(input, { growth, level: level + 1 });
  if (output === input) return input;
  const added = JSON.stringify(output).length - JSON.stringify(input).length;
  if (added <= 0) return output;
  growth.left = Math.min(growth.left, before - added);
  return growth.left < 0 ? JSON_REDACTION_PLACEHOLDER : output;
}

function parseLine(line: string): unknown {
  return parseStructured(line, line.includes('\\'));
}

const ESCAPE_BEFORE_EMAIL =
  /\\u(?:005c\\*u){0,16}(?:(00(?:0a|22|3c)|005c[nrt]?)|[\da-f]{4})(?=[\w.%+-]*@[a-z\d.-]+\.[a-z]{2,}\b)/gi;

const ESCAPES_IN_LOGIN =
  /(?:\\(?:u[\da-f]{4})*[nrt]?){1,16}\/(?=<redacted-email>)/gi;

function hideEscapesInLogins(text: string): string {
  return text.replace(ESCAPES_IN_LOGIN, '/');
}

function unusedCharacter(text: string): string {
  const used = new Set(text.match(/[\ue000-\uf8ff]/g));
  let code = 0xe000;
  while (used.has(String.fromCharCode(code))) code += 1;
  return String.fromCharCode(code);
}

export function redactSecretsForUpload(text: string): string {
  return hidePrefixedValues(redactSecrets(text));
}

export function redactSerializedLines(text: string): string {
  return hidePrefixedValues(
    redactLines(text, {
      level: 0,
      growth: { left: Math.max(text.length, NESTED_GROWTH_FLOOR) },
    }),
  );
}

function redactLines(text: string, upload: Upload): string {
  const originals = text.split('\n');
  const slash = unusedCharacter(text);
  const masked = redactSecrets(
    text.replace(ESCAPE_BEFORE_EMAIL, (escape, kept) =>
      kept ? `${escape}${slash}x` : `${slash}x`,
    ),
  )
    .split(slash)
    .join('/')
    .replace(/\\(?=<redacted-email>)/g, '\\n')
    .split('\n');
  const aligned = masked.length === originals.length;
  const isJson = (line: string): boolean => parseLine(line) !== undefined;
  const joinedJson = !aligned && originals.some(isJson);
  const unchanged = new Set(originals);
  return masked
    .map((line, index) => {
      const parsed = parseLine(line);
      if (parsed !== undefined) return redactParsed(line, parsed, upload);
      if (unchanged.has(line)) return hideEscapesInLogins(line);
      const broken = aligned
        ? isJson(originals[index] ?? '')
        : joinedJson && /^\s*(?:["[{]|<redacted>.)/.test(line);
      return broken
        ? JSON.stringify(JSON_REDACTION_PLACEHOLDER)
        : hideEscapesInLogins(line);
    })
    .join('\n');
}
