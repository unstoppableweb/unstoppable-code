import { dirname, join, relative, sep } from 'node:path';
import { isPathInside } from '../../path-safety';
import type { AgentSettingsWriter } from './closing';
import {
  type AgentSettingsPlace,
  type AgentSettingsPlaces,
  type AgentSettingsRules,
  mayHoldBack,
  MISSING,
  UNREAD,
} from './read-settings';

export interface KnownAgentSettings {
  readonly repository: string;
  readonly name: string;
  readonly fingerprint: string;
}

export interface AgreedAgentSettings extends KnownAgentSettings {
  readonly path: string;
}

export interface AgentSettingsNote {
  readonly id: string;
  readonly folder: string;
  readonly writer: AgentSettingsWriter;
  readonly searched: boolean;
  readonly unread: readonly string[];
  readonly agreed: readonly AgreedAgentSettings[];
  readonly before: Readonly<Record<string, AgentSettingsPlace>>;
  readonly after?: Readonly<Record<string, AgentSettingsPlace>>;
}

export interface SeenAgentSettings {
  readonly path: string;
  readonly fingerprint: string;
}

export interface ReplacedAgentSettings extends SeenAgentSettings {
  readonly allowed: boolean;
}

export interface AgentSettingsState {
  readonly seen: readonly SeenAgentSettings[];
  readonly replaced: readonly ReplacedAgentSettings[];
  readonly notes: readonly AgentSettingsNote[];
  readonly known: readonly KnownAgentSettings[];
  readonly notAgreed: readonly KnownAgentSettings[];
}

export interface AgentSettingsChange extends AgreedAgentSettings {
  readonly kind: 'new' | 'changed' | 'removed';
}

const keyOf = ({ repository, name, fingerprint }: KnownAgentSettings): string =>
  JSON.stringify([repository, name, fingerprint]);

export const nameIn = (place: AgentSettingsPlace, entry: string): string =>
  entry === '' ? place.name : `${place.name}/${entry}`;

const nameBelow = (folder: string, path: string): string =>
  relative(folder, path).split(sep).join('/');

export const isSame = (first: string, second: string): boolean =>
  first === second && first !== UNREAD;

export function withKnown(
  list: readonly KnownAgentSettings[],
  added: readonly KnownAgentSettings[],
  limit: number,
): KnownAgentSettings[] {
  const all = new Map<string, KnownAgentSettings>();
  for (const { repository, name, fingerprint } of [...list, ...added]) {
    const one = { repository, name, fingerprint };
    all.delete(keyOf(one));
    all.set(keyOf(one), one);
  }
  return [...all.values()].slice(-limit);
}

const versionOf = ({ path, fingerprint }: SeenAgentSettings): string =>
  JSON.stringify([path, fingerprint]);

export const waitsForReturn = ({
  replaced,
}: Pick<AgentSettingsState, 'replaced'>): ReplacedAgentSettings[] =>
  replaced.filter(({ allowed }) => !allowed);

export function withoutReturned(
  state: Pick<AgentSettingsState, 'replaced'>,
  versions: readonly SeenAgentSettings[],
): SeenAgentSettings[] {
  const back = new Set(waitsForReturn(state).map(versionOf));
  return versions.filter((each) => !back.has(versionOf(each)));
}

export function versionsIn(
  places: Readonly<Record<string, AgentSettingsPlace>>,
): SeenAgentSettings[] {
  return Object.entries(places).flatMap(([path, { entries }]) =>
    Object.entries(entries)
      .filter(([, fingerprint]) => fingerprint !== UNREAD)
      .map(([entry, fingerprint]) => ({
        path: entry === '' ? path : join(path, entry),
        fingerprint,
      })),
  );
}

export function withSeen(
  { seen, replaced }: Pick<AgentSettingsState, 'seen' | 'replaced'>,
  now: readonly SeenAgentSettings[],
  isGone: (path: string) => boolean,
  limit: number,
): Pick<AgentSettingsState, 'seen' | 'replaced'> {
  const current = new Map(now.map((each) => [each.path, each.fingerprint]));
  const listed = new Set(replaced.map(versionOf));
  const left = seen.filter(
    ({ path, fingerprint }) =>
      (current.get(path) ?? (isGone(path) ? MISSING : fingerprint)) !==
      fingerprint,
  );
  return {
    seen: [
      ...seen.filter(({ path }) => !current.has(path) && !isGone(path)),
      ...now.filter(({ fingerprint }) => fingerprint !== MISSING),
    ].slice(-limit),
    replaced: [
      ...replaced,
      ...left
        .filter((each) => !listed.has(versionOf(each)))
        .map(({ path, fingerprint }) => ({
          path,
          fingerprint,
          allowed: false,
        })),
    ].slice(-limit),
  };
}

export function allowingReturn(
  replaced: readonly ReplacedAgentSettings[],
  agreed: readonly SeenAgentSettings[],
): ReplacedAgentSettings[] {
  const versions = new Set(agreed.map(versionOf));
  return replaced.map((each) =>
    versions.has(versionOf(each)) ? { ...each, allowed: true } : each,
  );
}

export function without(
  list: readonly KnownAgentSettings[],
  removed: readonly KnownAgentSettings[],
): KnownAgentSettings[] {
  const keys = new Set(removed.map(keyOf));
  return list.filter((each) => !keys.has(keyOf(each)));
}

const entryNames = (
  ...places: readonly (AgentSettingsPlace | undefined)[]
): Set<string> =>
  new Set(places.flatMap((place) => Object.keys(place?.entries ?? {})));

function changeOf(
  note: AgentSettingsNote,
  path: string,
  entry: string,
  now: AgentSettingsPlace | undefined,
): AgentSettingsChange['kind'] | undefined {
  const before = note.before[path];
  const after = note.after?.[path];
  const current = now?.entries[entry] ?? MISSING;
  const old = before?.entries[entry] ?? MISSING;
  if (isSame(current, old)) return undefined;
  const wasLeftAlone =
    before !== undefined &&
    after !== undefined &&
    isSame(after.entries[entry] ?? MISSING, old);
  if (wasLeftAlone) return undefined;
  if (current !== MISSING) return old === MISSING ? 'new' : 'changed';
  return mayHoldBack(path, entry) ? 'removed' : undefined;
}

const rulesAt = (
  place: AgentSettingsPlace | undefined,
  entry: string,
): AgentSettingsRules[] =>
  Object.entries(place?.rules ?? {})
    .filter(([name]) => entry === '' || name === entry)
    .map(([, rules]) => rules);

function losesRules(
  before: AgentSettingsPlace | undefined,
  now: AgentSettingsPlace,
  entry: string,
): boolean {
  const left = rulesAt(now, entry);
  return rulesAt(before, entry).some(
    ({ deny, ask }) =>
      deny.some((rule) => !left.some((each) => each.deny.includes(rule))) ||
      ask.some((rule) => !left.some((each) => each.ask.includes(rule))),
  );
}

const wasAnswered = (
  { agreed }: AgentSettingsNote,
  one: AgreedAgentSettings,
): boolean =>
  agreed.some(
    (each) =>
      keyOf(each) === keyOf(one) &&
      (one.fingerprint !== MISSING || each.path === one.path),
  );

export function withAnswers(
  note: AgentSettingsNote,
  answers: readonly AgreedAgentSettings[],
  places: AgentSettingsPlaces,
): AgentSettingsNote {
  const nameOf = ({ repository, name }: KnownAgentSettings): string =>
    JSON.stringify([repository, name]);
  const answered = new Set(answers.map(nameOf));
  const before = { ...note.before };
  if (!note.after)
    for (const [path, now] of places) {
      if (!covers(note, path)) continue;
      const old = before[path] ?? { ...now, entries: {}, rules: {} };
      const entries = { ...old.entries };
      const rules = { ...old.rules };
      let isAnswered = false;
      for (const { path: at, fingerprint } of answers) {
        const entry =
          at === path
            ? ''
            : isPathInside(path, at)
              ? nameBelow(path, at)
              : undefined;
        if (
          entry === undefined ||
          (now.entries[entry] ?? MISSING) !== fingerprint
        )
          continue;
        isAnswered = true;
        if (fingerprint === MISSING) delete entries[entry];
        else entries[entry] = fingerprint;
        for (const name of new Set([
          ...Object.keys(rules),
          ...Object.keys(now.rules),
        ])) {
          if (entry !== '' && name !== entry) continue;
          const kept = now.rules[name];
          if (kept) rules[name] = kept;
          else delete rules[name];
        }
      }
      if (isAnswered) before[path] = { ...old, entries, rules };
    }
  return {
    ...note,
    before,
    agreed: [
      ...note.agreed.filter((each) => !answered.has(nameOf(each))),
      ...answers,
    ],
  };
}

export function withSightOf(
  note: AgentSettingsNote,
  dropped: readonly AgentSettingsNote[],
): AgentSettingsNote {
  return dropped.reduce(
    (kept, { searched, unread }) => ({
      ...kept,
      searched: kept.searched || searched,
      unread: kept.unread.filter((folder) => unread.includes(folder)),
    }),
    note,
  );
}

export function covers(note: AgentSettingsNote, path: string): boolean {
  return isPathInside(note.folder, path);
}

export function findChanges(
  { notes, known, notAgreed, replaced }: AgentSettingsState,
  places: AgentSettingsPlaces,
): AgentSettingsChange[] {
  const seen = new Set(known.map(keyOf));
  const refused = new Set(notAgreed.map(keyOf));
  const back = new Set(waitsForReturn({ replaced }).map(versionOf));
  const changes: AgentSettingsChange[] = [];
  for (const [path, now] of places) {
    const covering = notes.filter((note) => covers(note, path));
    const names = entryNames(
      now,
      ...covering.map(({ before }) => before[path]),
    );
    for (const entry of names) {
      if (now.only !== undefined && entry !== now.only) continue;
      const one = {
        repository: now.repository,
        name: nameIn(now, entry),
        fingerprint: now.entries[entry] ?? MISSING,
        path: entry === '' ? path : join(path, entry),
      };
      const isKnown = one.fingerprint !== MISSING && seen.has(keyOf(one));
      const [kind] = covering.flatMap((note) => {
        const found = changeOf(note, path, entry, now);
        const isSettled =
          wasAnswered(note, one) ||
          (isKnown && !losesRules(note.before[path], now, entry));
        return found === undefined || isSettled ? [] : found;
      });
      if (
        kind !== undefined ||
        back.has(versionOf(one)) ||
        (!isKnown && refused.has(keyOf(one)))
      )
        changes.push({ ...one, kind: kind ?? 'changed' });
    }
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : 1));
}

export function agreedBefore(
  state: AgentSettingsState,
  path: string,
  now: AgentSettingsPlace,
): AgentSettingsPlace {
  const changed = new Set(
    findChanges({ ...state, replaced: [] }, new Map([[path, now]])).map(
      ({ name }) => name,
    ),
  );
  if (changed.size === 0) return now;
  const older = state.notes
    .filter((note) => covers(note, path))
    .map(({ before }) => before[path]);
  const entries: Record<string, string> = {};
  const rules: Record<string, AgentSettingsRules> = {};
  for (const entry of entryNames(now, ...older)) {
    const isChanged = changed.has(nameIn(now, entry));
    const source = isChanged
      ? older.find((place) => place?.entries[entry] !== undefined)
      : now;
    const fingerprint = source?.entries[entry];
    if (fingerprint !== undefined) entries[entry] = fingerprint;
    for (const [name, kept] of Object.entries(source?.rules ?? {}))
      if (entry === '' || name === entry) rules[name] = kept;
  }
  return { ...now, entries, rules };
}

const PATH_RULE =
  /^(Read|Edit|MultiEdit|Write|NotebookEdit|NotebookRead|Glob|Grep|LS)\(\/(?!\/)/;

function fullPathRules(
  rules: readonly string[],
  folders: readonly string[],
): string[] {
  const roots = folders.map((folder) =>
    folder
      .split(sep)
      .join('/')
      .replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)
      .replace(/\/$/, ''),
  );
  return rules.flatMap((rule) =>
    PATH_RULE.test(rule)
      ? roots.map((root) =>
          rule.replace(PATH_RULE, (_, tool: string) => `${tool}(/${root}/`),
        )
      : [rule],
  );
}

export function rulesFor(
  notes: readonly AgentSettingsNote[],
  places: AgentSettingsPlaces,
  changes: readonly AgentSettingsChange[],
  top: string,
): AgentSettingsRules {
  const changed = new Set(changes.map(({ path }) => path));
  const all = [...places].flatMap(([path, now]) =>
    [
      ...Object.values(now.rules),
      ...notes
        .flatMap(({ before }) => Object.values(before))
        .filter(
          ({ repository, name }) =>
            repository === now.repository && name === now.name,
        )
        .flatMap(({ rules }) => Object.entries(rules))
        .filter(
          ([entry]) => changed.has(path) || changed.has(join(path, entry)),
        )
        .map(([, rules]) => rules),
    ].map(({ deny, ask }) => {
      const folders = [dirname(path), ...(now.only === undefined ? [] : [top])];
      return {
        deny: fullPathRules(deny, folders),
        ask: fullPathRules(ask, folders),
      };
    }),
  );
  return {
    deny: [...new Set(all.flatMap(({ deny }) => deny))],
    ask: [...new Set(all.flatMap(({ ask }) => ask))],
  };
}
