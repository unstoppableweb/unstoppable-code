import { createHash } from 'node:crypto';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { SecretDetector } from '@canopy/core-runtime/node/agent/secrets/secret-detector';
import { webSearchTextForCard } from '@canopy/core-runtime/node/agent/secrets';
import { chatTitleWords } from '@canopy/protocol';
import { AGENT_SECRET_REDACTION_MIN_LENGTH } from '@canopy/protocol/agent-secrets';
import {
  findSecretSpans,
  looksLikeSecret,
  SECRET_ASSIGNMENT_KEYS_SOURCE,
} from '@canopy/protocol/secret-redaction';
import { sessionSecretShape } from './chat-transfer-archive';
import {
  createSavedFieldScreen,
  HIDDEN,
  htmlUnescaped,
  inLines,
  jsonUnescaped,
  MAX_ESCAPE_LEVELS,
  TERMINAL_CODE,
} from './remote-device-saved-fields';
import {
  lineEnd,
  namedSecretValues,
  SECRET_NAME_SOURCE,
  type TextRange,
} from './remote-device-secret-values';

const assignmentTo = (names: string): RegExp =>
  new RegExp(`(?:${names})["']?\\s*[:=]`, 'i');
const FILE_ASSIGNMENT = assignmentTo(SECRET_ASSIGNMENT_KEYS_SOURCE);
const CHAT_ASSIGNMENT = assignmentTo(SECRET_NAME_SOURCE);

const URL_PASSWORD =
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^:\s/?#"]*:[^\s/?#"]+@/i;

const URL_RAW_PASSWORD =
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^:\s/?#"[\]]*:(?!\d{1,5}[/?#])(?:(?!:\/\/)[^\s"'`<>{}]){0,127}[^\s"'`<>{}/]@[a-z0-9[$]/i;

const KEY_LABEL = '(?=[^\\n]{0,60}PRIVATE KEY)';
const KEY_BEGIN = `--[ ]?BEGIN ${KEY_LABEL}|PuTTY-User-Key-File`;
const KEY_END = `--[ ]?END ${KEY_LABEL}|Private-MAC:`;
const PRIVATE_KEY = new RegExp(`${KEY_BEGIN}|${KEY_END}`);
const KEY_EDGES = new RegExp(`(-{0,5}(?:${KEY_BEGIN}))|${KEY_END}`, 'g');

const CREDENTIAL_HEADER =
  /(?<![a-z0-9_])(?:proxy-authorization|authorization|set-cookie|cookie)["']?\s*[:=]/i;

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

function checkFor(
  values: Iterable<string>,
  assignment: RegExp,
): {
  readonly detector: SecretDetector | undefined;
  readonly squeezedDetector: SecretDetector | undefined;
  readonly shortest: number;
  readonly short: readonly string[];
  readonly held: (form: string, withShort?: boolean) => HeldInText | undefined;
} {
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
    const name = `SECRET_${count}`;
    count += 1;
    named[name] = value;
    const flat = withoutBlanks(value);
    if (flat.length >= AGENT_SECRET_REDACTION_MIN_LENGTH) squeezed[name] = flat;
  }
  const detector = count > 0 ? new SecretDetector([named]) : undefined;
  const squeezedDetector =
    count > 0 ? new SecretDetector([squeezed]) : undefined;
  const shortest = [
    ...(detector?.forms ?? []),
    ...(squeezedDetector?.forms ?? []),
  ].reduce((length, form) => Math.min(length, form.length), Infinity);
  const shortHeld = shortKeys(short);
  const held = (form: string, withShort = true): HeldInText | undefined => {
    if (form.includes('\u001B') || form.includes('\u009B'))
      return 'terminal_codes';
    if (
      assignment.test(form) ||
      URL_PASSWORD.test(form) ||
      URL_RAW_PASSWORD.test(form) ||
      PRIVATE_KEY.test(form) ||
      CREDENTIAL_HEADER.test(form) ||
      findSecretSpans(form).length > 0 ||
      sessionSecretShape(form) !== null
    )
      return 'secret';
    if (withShort && holdsShort(form, shortHeld)) return 'secret';
    if (detector && squeezedDetector && form.length >= shortest) {
      const flatText = withoutBlanks(form);
      if (
        detector.holds(form) ||
        detector.holds(flatText) ||
        squeezedDetector.holds(flatText)
      )
        return 'secret';
    }
    return undefined;
  };
  return { detector, squeezedDetector, shortest, short, held };
}

export function heldInText(
  text: string,
  values: Iterable<string>,
): HeldInText | undefined {
  const { held } = checkFor(values, FILE_ASSIGNMENT);
  return held(text) ?? held(jsonUnescaped(text));
}

const MARKED_VALUE = new RegExp(
  `(?:${SECRET_NAME_SOURCE}["']?\\s*[:=]\\s*["'\`]{0,3}(?:Bearer\\s+)?|(?<=://[^:\\s/]{0,256}:))${HIDDEN}(?=["'\`]{0,3}(?:[\\s,;)}\\]&@]|$))|${HIDDEN}`,
  'gi',
);
const MARKS_ONLY = new RegExp(`^(?:${HIDDEN})+$`);
const LAST_WORD = /(?<!\S)\S+(?=\s*$)/;
const WORD_BEFORE_CUT = /(?<![^\s\u2026])[^\s\u2026]+(?=\s*\u2026)/g;
const DOTS = '(?:\\.{3}|\u2026)';
const RUN = `(?:(?!${DOTS})\\S)+`;
const RUN_BEFORE_DOTS = new RegExp(`(?<=^|\\s|${DOTS})${RUN}(?=${DOTS})`, 'g');
const RUN_AFTER_DOTS = new RegExp(`(?<=${DOTS})${RUN}`, 'g');
const JSON_FIELD = /"[^"\\]*(?:\\.[^"\\]*)*"|[^\s"[\]{},:]+/g;
const PROVIDER_IDS =
  /(?:[sS]ession|[tT]hread|(?<!agentSent\/)[dD]elegation)Ids?$|\/(?:agentsStates|delegationSegment|receiver(?:Agents|Times))$/;
const SECRET_KEY = new RegExp(`${SECRET_NAME_SOURCE}(?:\\s*[:=])?\\s*$`, 'i');
const COUNT_KEY = /tokens$/i;
const VALUE_KEY = /value/i;
const VALUE_OPTION = /^--?[\w-]*value[\w-]*(=|$)/i;

const FIXED_WORD =
  /^(?:\/(?:messages|latestHumanMessage|blocks|changes))*\/(?:(?:type|role|kind|phase)=[a-z_.]*|(?:text|output)=(?:Picture|Output) not shown here\.)$/;
const NAMES_ONLY =
  /\/(?:type|role|kind|status|state|phase|provider|surface|scope)$|(?:\/i|I)ds?$|(?:At|Mode|Source|Epoch|Speed)$/;
const CUT_NOTE =
  /(?:\[|# \()[^\n[\]\u2026]{0,80}\b(?:truncated|omitted|full text is kept|stored separately)\b(?:[^\n[\]\u2026]{0,160}\])?/gi;
const CUT_FLAG = /^(?:truncated|outputTruncated|detailOmitted)$/;
const REPLY_TEXT = /^\/messages\/blocks\/(?:text|providerErrorDetails)$/;
const CUT_FIELD =
  /\/(?:content|(?:old|new)Text|error(?:\/message)?)$|^\/messages\/blocks\/text$/;
const CUT_LENGTH =
  /\/factText=500$|\/(?:title|storedTitle|customTitle|reason)=256$|=4096$/;
const standIn = (id: string): string =>
  createHash('sha256').update(id).digest('base64url').slice(0, 22);
const BUILT_ID =
  /^(?:(?:delegated-agent|(?:codex-agent-)?subagent|files-left-out|codex-context-compaction|postcompact)[-:]|ses_[^:]+:|[\da-f-]{36}:\d+:)/;
const REAL_IDS = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|\bses_[\da-zA-Z]+/g;
const withoutRealIds = (id: string): string =>
  BUILT_ID.test(id) ? id.replace(REAL_IDS, standIn) : id;
const FIELD_NAME = /^[a-zA-Z]+$/;
const ID_SOURCE =
  '(?:[a-z]{1,16}[_-])?[\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12}(?:-\\d{1,9})?';
const UUID_LENGTH = 36;
const WHOLE_ID = new RegExp(`^${ID_SOURCE}$`);
const QUOTED_IDS = new RegExp(`(?<=")${ID_SOURCE}(?=\\\\*")`, 'g');
const SHORTEST_REACH = 128;
const SHORTEST_KEY = 8;
const SHORTEST_PICTURE = 256;
const ENCODED = /[\w+/\\-]{60,4096}|(?<=[\w+/\\-]{60})[\w+/\\=-]{1,4096}/g;
const ENCODED_SIGNS = [/\d/, /[a-z]/, /[A-Z]/];

const withoutBlanks = (text: string): string => text.replace(/\s+/g, '');
const isOption = (entry: unknown): boolean =>
  typeof entry === 'string' && entry.startsWith('-');

const namesSecret = (entry: unknown): boolean =>
  typeof entry === 'string' && SECRET_KEY.test(entry);

const namesNext = (name: unknown, next: unknown): boolean =>
  namesSecret(name) && !(isOption(name) && isOption(next));

const isOptionValue = (option: unknown, entry: unknown): boolean =>
  (typeof option === 'string' && VALUE_OPTION.exec(option)?.[1] === '') ||
  (typeof entry === 'string' && VALUE_OPTION.exec(entry)?.[1] === '=');

function privateKeysIn(text: string): TextRange[] {
  const keys: TextRange[] = [];
  let start: number | undefined;
  for (const { 1: begins, index } of text.matchAll(KEY_EDGES))
    if (begins !== undefined) start ??= index;
    else {
      keys.push({ start: start ?? 0, end: lineEnd(text, index) });
      start = undefined;
    }
  if (start !== undefined) keys.push({ start, end: text.length });
  return keys;
}

function linesOf(text: string): (at: number) => TextRange {
  let line = { start: 0, end: lineEnd(text, 0) };
  return (at) => {
    while (line.end < at)
      line = { start: line.end + 1, end: lineEnd(text, line.end + 1) };
    return line;
  };
}

const isKeyStart = (run: string): boolean =>
  run.length >= SHORTEST_KEY &&
  /\d|_|^[^a-z]*[a-z][^A-Z]*[A-Z]/.test(run) &&
  !/[([{,;:=<]$/.test(run);

const isKeyEnd = (run: string): boolean =>
  run.length >= SHORTEST_KEY && /\d/.test(run) && !/^[([{)\],;:]/.test(run);

function picturesIn(text: string): TextRange[] {
  const runs: TextRange[] = [];
  for (const { 0: run, index } of text.matchAll(ENCODED)) {
    const end = index + run.length;
    const last = runs[runs.length - 1];
    if (last && text.slice(last.end, index).trim() === '')
      runs[runs.length - 1] = { start: last.start, end };
    else runs.push({ start: index, end });
  }
  return runs.filter(({ start, end }) => {
    const run = text.slice(start, end);
    return (
      run.length >= SHORTEST_PICTURE &&
      ENCODED_SIGNS.every((sign) => sign.test(run))
    );
  });
}

export const isWhole = (row: Record<string, unknown>): boolean =>
  row.claudeUuid !== undefined && row.truncated !== true;

export type SecretScreen = (
  value: unknown,
  field: (name: string, entry: unknown, owner: object, path: string) => unknown,
  fixed: RegExp,
  isTyped: (part: Record<string, unknown>, path: string) => boolean,
) => unknown;

export function createSecretScreen(values: readonly string[]): SecretScreen {
  const { detector, squeezedDetector, shortest, short, held } = checkFor(
    [
      ...values,
      ...values.flatMap(inLines),
      ...values.map(webSearchTextForCard),
      ...values
        .map(chatTitleWords)
        .filter((words) => words.length >= AGENT_SECRET_REDACTION_MIN_LENGTH),
    ],
    CHAT_ASSIGNMENT,
  );
  const escaped = [...short]
    .sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/\W/g, '\\$&'));
  const markOrShort = new RegExp([HIDDEN, ...escaped].join('|'), 'g');
  const withoutShort = (text: string): string =>
    text.replace(markOrShort, HIDDEN);
  const withoutFields = createSavedFieldScreen(values);
  const reach = Math.max(
    SHORTEST_REACH,
    ...(detector?.forms ?? []).map((form) => 2 * form.length),
  );
  const cutsIn = (text: string, isProse: boolean): TextRange[] => {
    const cuts: TextRange[] = [];
    for (const [pattern, isCut] of [
      [RUN_BEFORE_DOTS, isKeyStart],
      [RUN_AFTER_DOTS, isKeyEnd],
      [WORD_BEFORE_CUT, (): boolean => !isProse],
    ] as const)
      for (const { 0: run, index } of text.matchAll(pattern))
        if (isCut(run)) cuts.push({ start: index, end: index + run.length });
    const [lineBefore, lineAfter] = [linesOf(text), linesOf(text)];
    for (const { 0: note, index: at } of text.matchAll(CUT_NOTE)) {
      const after = at + note.length;
      cuts.push(
        { start: lineBefore(Math.max(0, at - reach)).start, end: at },
        {
          start: after,
          end: lineAfter(Math.min(text.length, after + reach)).end,
        },
      );
    }
    return cuts.filter(({ start, end }) => start < end);
  };
  const spacedIn = (text: string): TextRange[] => {
    const flat = withoutBlanks(text);
    if (!squeezedDetector?.holds(flat)) return [];
    const places: number[] = [];
    for (let at = 0; at < text.length; at += 1)
      if (text.charAt(at).trim() !== '') places.push(at);
    return squeezedDetector.heldRanges(flat, false).map(([start, end]) => ({
      start: places[start],
      end: places[end - 1] + 1,
    }));
  };
  const isOpenId = (text: string): boolean =>
    WHOLE_ID.test(text) &&
    !looksLikeSecret(text) &&
    !detector
      ?.heldRanges(text, false)
      .some(([start, end]) => end - start >= UUID_LENGTH);
  const heldWith =
    (withShort: boolean) =>
    (form: string): boolean =>
      held(
        form
          .replace(MARKED_VALUE, '')
          .replace(QUOTED_IDS, (id) => (isOpenId(id) ? '' : id)),
        withShort,
      ) !== undefined;
  const holds = (text: string, isHeld = heldWith(false)): boolean => {
    let forms = [text];
    for (let level = 0; level < MAX_ESCAPE_LEVELS; level += 1) {
      if (forms.some((form) => isHeld(form))) return true;
      const next = new Set(
        forms.flatMap((form) => [jsonUnescaped(form), htmlUnescaped(form)]),
      );
      for (const form of forms) next.delete(form);
      if (next.size === 0) return false;
      forms = [...next];
    }
    return true;
  };
  const settled = (text: string, isHeld = heldWith(false)): string => {
    if (!holds(text, isHeld)) return text;
    const lines = text
      .split('\n')
      .map((line) => (holds(line, isHeld) ? HIDDEN : line))
      .join('\n');
    return holds(lines, isHeld) ? HIDDEN : lines;
  };
  return (value, field, fixed, isTyped) => {
    let [canGuess, isProse] = [false, false];
    let cutFields: RegExp | undefined;
    const named = (text: string, hasCuts = false): string => {
      const saved =
        detector && text.length >= shortest
          ? detector.heldRanges(text, false)
          : [];
      const spans = [
        ...saved.map(([start, end]) => ({ start, end })),
        ...findSecretSpans(text),
        ...namedSecretValues(text, new Map(saved)).filter(
          ({ start, end }) => !MARKS_ONLY.test(text.slice(start, end)),
        ),
        ...privateKeysIn(text),
        ...picturesIn(text),
        ...spacedIn(text),
        ...(hasCuts ? cutsIn(text, isProse) : []),
      ].sort((a, b) => a.start - b.start || b.end - a.end);
      let [shown, at] = ['', 0];
      for (const { start, end } of spans) {
        if (end <= at) continue;
        if (start >= at) shown += text.slice(at, start) + HIDDEN;
        at = end;
      }
      return shown + text.slice(at);
    };
    const plain = (text: string): string => {
      const left = settled(named(text, true));
      return short.length > 0 && !canGuess
        ? settled(withoutShort(left), heldWith(true))
        : left;
    };
    const holdsAcrossFields = (json: string): boolean => {
      const fields = json.replace(JSON_FIELD, (one) => 'x'.repeat(one.length));
      return spacedIn(json).some(({ start, end }) =>
        /[^x]/.test(fields.slice(start, end)),
      );
    };
    const checked = (raw: string): string => {
      const text = raw.replace(TERMINAL_CODE, '');
      let parsed: unknown;
      try {
        parsed = /^\s*[[{]/.test(text) ? JSON.parse(text) : undefined;
      } catch {
        return plain(text);
      }
      try {
        if (parsed === undefined) return plain(text);
        const whole = JSON.stringify(parsed);
        const shown = JSON.stringify(walk(parsed, true));
        const isSame = withoutBlanks(text) === withoutBlanks(whole);
        if (shown === whole) return isSame && !holds(text) ? text : plain(text);
        return !isSame || holds(shown) || holdsAcrossFields(text)
          ? HIDDEN
          : shown;
      } catch (error) {
        if (error instanceof RangeError) return HIDDEN;
        throw error;
      }
    };
    const hiddenIf = (
      isValue: boolean,
      entry: unknown,
      shown: unknown,
    ): unknown =>
      isValue && entry !== null && typeof entry !== 'boolean' ? HIDDEN : shown;
    const walk = (part: unknown, isJson: boolean, path = ''): unknown => {
      if (typeof part === 'string') {
        if (!isJson && PROVIDER_IDS.test(path)) return standIn(part);
        if (!isJson && NAMES_ONLY.test(path) && BUILT_ID.test(part))
          return withoutRealIds(named(part));
        if (isOpenId(part))
          return isJson ? part : withoutFields(part, part, canGuess);
        const word = `${path}=${part}`;
        if (!isJson && (FIXED_WORD.test(word) || fixed.test(word))) return part;
        if (isJson) return checked(part);
        const shown = NAMES_ONLY.test(path) ? named(part) : checked(part);
        if (
          !cutFields?.test(path) &&
          !CUT_LENGTH.test(`${path}=${part.length}`)
        )
          return withoutFields(part, shown, canGuess);
        const cut = shown.replace(LAST_WORD, HIDDEN);
        return cut === part && part !== ''
          ? HIDDEN
          : withoutFields(part, cut, canGuess);
      }
      if (Array.isArray(part)) {
        const hasName = isJson && part.some(namesSecret);
        return part.map((entry, at) =>
          hiddenIf(
            hasName &&
              (namesNext(part[at - 1], entry) ||
                isOptionValue(part[at - 1], entry)),
            entry,
            walk(entry, isJson, path),
          ),
        );
      }
      if (!isRecord(part)) {
        if (!isJson) return part;
        const text = named(String(part));
        const shown = canGuess ? text : withoutShort(text);
        return shown === String(part) ? part : shown;
      }
      const around = [canGuess, isProse] as const;
      const cutAround = cutFields;
      const isReply =
        !isJson && path === '/messages' && part.role === 'assistant';
      canGuess ||= !isJson && isTyped(part, path);
      isProse &&= /^(?:undefined|text|thinking)$/.test(String(part.type));
      isProse ||= canGuess || isReply;
      if (isReply && !isWhole(part)) cutFields = REPLY_TEXT;
      if (
        !isJson &&
        Object.keys(part).some(
          (name) => CUT_FLAG.test(name) && part[name] === true,
        )
      )
        cutFields = CUT_FIELD;
      const naming = Object.keys(part).filter((name) =>
        namesSecret(part[name]),
      );
      const all = Object.fromEntries(
        Object.entries(part).flatMap(([name, entry]) => {
          const at = `${path}/${name.replace(/[/=%]/g, '%')}`;
          const kept = isJson ? entry : field(name, entry, part, at);
          if (kept === undefined) return [];
          const shown = walk(kept, isJson, at);
          const isValue =
            (isJson || path !== '/messageOrdinals') &&
            ((SECRET_KEY.test(name) &&
              !(typeof kept === 'number' && COUNT_KEY.test(name))) ||
              (VALUE_KEY.test(name) && naming.some((other) => other !== name)));
          const shownName =
            !isJson && PROVIDER_IDS.test(path)
              ? standIn(name)
              : isOpenId(name) || (!isJson && FIELD_NAME.test(name))
                ? name
                : isJson
                  ? checked(name)
                  : withoutRealIds(named(name));
          return [[shownName, hiddenIf(isValue, kept, shown)]];
        }),
      );
      [canGuess, isProse] = around;
      cutFields = cutAround;
      return all;
    };
    return walk(value, false);
  };
}
