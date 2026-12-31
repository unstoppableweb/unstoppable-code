import { SecretDetector } from '@canopy/core-runtime/node/agent/secrets/secret-detector';
import { AGENT_SECRET_REDACTION_MIN_LENGTH } from '@canopy/protocol/agent-secrets';
import {
  findSecretSpans,
  SECRET_ASSIGNMENT_KEYS_SOURCE,
} from '@canopy/protocol/secret-redaction';
import { sessionSecretShape } from './chat-transfer-archive';

const VALUE_NAME = 'SECRET';

const ASSIGNMENT = new RegExp(
  `(?:${SECRET_ASSIGNMENT_KEYS_SOURCE})["']?\\s*[:=]`,
  'i',
);

const URL_PASSWORD =
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^:\s/?#"]*:[^\s/?#"]+@/i;

const URL_RAW_PASSWORD =
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^:\s/?#"[\]]*:(?!\d{1,5}[/?#])(?:(?!:\/\/)[^\s"'`<>{}]){0,127}[^\s"'`<>{}/]@[a-z0-9[$]/i;

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,10}-----/;

const CREDENTIAL_HEADER =
  /(?<![a-z0-9_])(?:proxy-authorization|authorization|set-cookie|cookie)["']?\s*[:=]/i;

const JSON_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ['\\', '\\'],
  ['/', '/'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
]);

function jsonUnescaped(text: string): string {
  return text.replace(
    /\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g,
    (escape: string, hex?: string, char?: string): string =>
      hex === undefined
        ? (JSON_ESCAPES.get(char ?? '') ?? escape)
        : String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

const UNIT = 0x10000;

function shortKeys(
  values: readonly string[],
): ReadonlyMap<number, ReadonlySet<number>> {
  const byLength = new Map<number, Set<number>>();
  for (const value of values) {
    let key = 0;
    for (let index = 0; index < value.length; index += 1)
      key = key * UNIT + value.charCodeAt(index);
    const keys = byLength.get(value.length) ?? new Set<number>();
    keys.add(key);
    byLength.set(value.length, keys);
  }
  return byLength;
}

function holdsShort(
  text: string,
  byLength: ReadonlyMap<number, ReadonlySet<number>>,
): boolean {
  for (const [length, keys] of byLength) {
    const oldest = UNIT ** (length - 1);
    let key = 0;
    for (let index = 0; index < text.length; index += 1) {
      key =
        (index >= length ? key % oldest : key) * UNIT + text.charCodeAt(index);
      if (index >= length - 1 && keys.has(key)) return true;
    }
  }
  return false;
}

export type HeldInText = 'secret' | 'terminal_codes';

export function heldInText(
  text: string,
  values: Iterable<string>,
): HeldInText | undefined {
  const named: Record<string, string> = {};
  const squeezed: Record<string, string> = {};
  const short: string[] = [];
  let count = 0;
  for (const value of new Set(values)) {
    if (value.length === 0) continue;
    if (value.length < AGENT_SECRET_REDACTION_MIN_LENGTH) {
      short.push(value);
      continue;
    }
    const name = `${VALUE_NAME}_${count}`;
    count += 1;
    named[name] = value;
    const flat = value.replace(/\s+/g, '');
    if (flat.length >= AGENT_SECRET_REDACTION_MIN_LENGTH) squeezed[name] = flat;
  }
  const detector = count > 0 ? new SecretDetector([named]) : undefined;
  const squeezedDetector =
    count > 0 ? new SecretDetector([squeezed]) : undefined;
  const shortHeld = shortKeys(short);
  const unescaped = jsonUnescaped(text);
  for (const form of unescaped === text ? [text] : [text, unescaped]) {
    if (form.includes('\u001B') || form.includes('\u009B'))
      return 'terminal_codes';
    if (
      ASSIGNMENT.test(form) ||
      URL_PASSWORD.test(form) ||
      URL_RAW_PASSWORD.test(form) ||
      PRIVATE_KEY.test(form) ||
      CREDENTIAL_HEADER.test(form) ||
      findSecretSpans(form).length > 0 ||
      sessionSecretShape(form) !== null
    )
      return 'secret';
    if (holdsShort(form, shortHeld)) return 'secret';
    if (detector && squeezedDetector) {
      const flatText = form.replace(/\s+/g, '');
      if (
        detector.holds(form) ||
        detector.holds(flatText) ||
        squeezedDetector.holds(flatText)
      )
        return 'secret';
    }
  }
  return undefined;
}
