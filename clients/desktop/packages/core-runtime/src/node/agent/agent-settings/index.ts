import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import type { StorageOwnershipRow } from '../../../storage';
import { isPathInside } from '../../path-safety';
import { isErrnoException } from '../../type-guards';
import {
  type AgentSettingsWriter,
  joinWriters,
  mayClose,
  type StepCommands,
  waitsForRestart,
  type WriterNow,
} from './closing';
import {
  agreedBefore,
  allowingReturn,
  type AgentSettingsChange,
  type AgentSettingsNote,
  type AgentSettingsState,
  type AgreedAgentSettings,
  covers,
  findChanges,
  type KnownAgentSettings,
  nameIn,
  rulesFor,
  versionsIn,
  waitsForReturn,
  withAnswers,
  withKnown,
  without,
  withoutReturned,
  withSeen,
  withSightOf,
} from './compare';
import {
  type AgentSettingsPlace,
  type AgentSettingsPlaces,
  type AgentSettingsRules,
  type FoundAgentSettings,
  foldersFrom,
  foldersOfSettings,
  gitTopOf,
  isReadByClaude,
  LOCAL_SETTINGS,
  mainCheckoutOf,
  MISSING,
  readPlacesBelow,
  readPlacesIn,
  UNREAD,
} from './read-settings';
import { createAgentSettingsStore } from './store';

export {
  AGENT_SETTINGS_NOTES_FILE,
  AgentSettingsNotesUnreadableError,
} from './store';
export type { AgentSettingsChange, AgreedAgentSettings } from './compare';
export type { AgentSettingsRules } from './read-settings';
export type { AgentSettingsWriter, StepCommands } from './closing';
export * from './claude-start';
export * from './claude-session-settings';

const MAX_KNOWN = 5_000;
const MAX_NOT_AGREED = 50_000;
const MAX_VERSIONS = 5_000;

export type AgentSettingsCheck =
  | { readonly agreed: true }
  | {
      readonly agreed: false;
      readonly changes: readonly AgentSettingsChange[];
      readonly unsearched: boolean;
      readonly rules: AgentSettingsRules;
    };

export interface AgentSettingsNotes {
  readonly open: (writes: {
    readonly folder: string;
    readonly process: AgentSettingsWriter['process'];
    readonly contained: boolean;
    readonly id?: string;
  }) => Promise<string>;
  readonly end: (id: string, commands: StepCommands) => Promise<void>;
  readonly check: (
    folder: string,
    reach?: 'loaded' | 'below',
    reader?: 'claude' | 'codex' | 'any',
  ) => Promise<AgentSettingsCheck>;
  readonly isWatched: (folder: string) => Promise<boolean>;
  readonly rules: (folder: string) => Promise<AgentSettingsRules>;
  readonly onClosed: (
    listener: (folder: string | undefined) => void,
  ) => () => void;
  readonly agree: (shown: readonly AgreedAgentSettings[]) => Promise<void>;
}

export interface AgentSettingsNotesOptions {
  readonly dataRoot: string;
  readonly platform: string | null;
  readonly inspectProcess: WriterNow['inspect'];
  readonly readBoot: () => Promise<string | null>;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly searchLimit?: number;
}

async function realFolder(folder: string): Promise<string | undefined> {
  try {
    return await realpath(folder);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

const knownIn = (place: AgentSettingsPlace): KnownAgentSettings[] =>
  Object.entries(place.entries)
    .filter(([, fingerprint]) => fingerprint !== UNREAD)
    .map(([entry, fingerprint]) => ({
      repository: place.repository,
      name: nameIn(place, entry),
      fingerprint,
    }));

async function readLocalSettingsOfMainCheckout(
  folder: string,
  top: string | undefined,
): Promise<AgentSettingsPlaces> {
  const main = await mainCheckoutOf(folder);
  if (main === undefined || main === top) return new Map();
  const local = ([entry]: readonly [string, unknown]): boolean =>
    entry === LOCAL_SETTINGS;
  return new Map(
    [...(await readPlacesIn([main]))].map(([path, place]) => [
      path,
      {
        ...place,
        only: LOCAL_SETTINGS,
        rules: Object.fromEntries(Object.entries(place.rules).filter(local)),
      },
    ]),
  );
}

export async function readAgentSettingsRules(
  folder: string,
): Promise<AgentSettingsRules> {
  const real = (await realFolder(folder)) ?? folder;
  const top = await gitTopOf(real);
  const own = new Map([
    ...(await readLocalSettingsOfMainCheckout(real, top)),
    ...(await readPlacesIn([real, ...(top ? [top] : [])])),
  ]);
  return rulesFor([], own, [], top ?? real);
}

const lostSight = (
  note: AgentSettingsNote,
  { complete, unread }: Pick<FoundAgentSettings, 'complete' | 'unread'>,
): boolean =>
  (note.searched && !complete) ||
  unread.some(
    (folder) => covers(note, folder) && !note.unread.includes(folder),
  );

const joinWaiting = (
  note: AgentSettingsNote,
  waiting: readonly AgentSettingsNote[],
): AgentSettingsNote => ({
  ...withSightOf(note, waiting),
  writer: waiting.map(({ writer }) => writer).reduce(joinWriters, note.writer),
});

const isUnreadIn = (
  places: Readonly<Record<string, AgentSettingsPlace>>,
  path: string,
): boolean =>
  Object.entries(places).some(
    ([place, { entries }]) =>
      isPathInside(place, path) && Object.values(entries).includes(UNREAD),
  );

const isSettled = (
  state: AgentSettingsState,
  note: AgentSettingsNote,
  found: FoundAgentSettings,
): boolean =>
  !lostSight(note, found) &&
  findChanges(
    { ...state, notes: [note], notAgreed: [], replaced: [] },
    found.places,
  ).length === 0;

export function createAgentSettingsNotes({
  dataRoot,
  platform,
  inspectProcess,
  readBoot,
  ownership,
  searchLimit,
}: AgentSettingsNotesOptions): AgentSettingsNotes {
  const store = createAgentSettingsStore(dataRoot, platform, ownership);
  const readBelow = (folder: string): Promise<FoundAgentSettings> =>
    readPlacesBelow(folder, searchLimit);
  const listeners = new Set<(folder: string | undefined) => void>();
  const closed = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();

  const tellClosed = (): void => {
    const folders = [...closed];
    closed.clear();
    for (const folder of folders)
      for (const listener of [...listeners]) listener(folder);
  };

  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work).finally(tellClosed);
    queue = result.catch(() => undefined);
    return result;
  };

  const close = async (
    state: AgentSettingsState,
    note: AgentSettingsNote,
  ): Promise<AgentSettingsState> => {
    closed.add(note.folder);
    const others = state.notes.filter(({ id }) => id !== note.id);
    const older = others.filter(
      ({ folder, after }) => after && folder === note.folder,
    );
    if ((await realFolder(note.folder)) === undefined)
      return { ...state, notes: others };
    const found = await readBelow(note.folder);
    const over = {
      ...withSightOf(note, older),
      after: Object.fromEntries(found.places),
    };
    if (isSettled(state, over, found)) return { ...state, notes: others };
    const changes = findChanges(
      { ...state, notes: [over], notAgreed: [], replaced: [] },
      found.places,
    );
    return {
      ...state,
      notes: [...others.filter((each) => !older.includes(each)), over],
      notAgreed: withKnown(
        state.notAgreed,
        changes.filter(
          ({ fingerprint }) => ![MISSING, UNREAD].includes(fingerprint),
        ),
        MAX_NOT_AGREED,
      ),
    };
  };

  const isOver = async (
    { writer, folder }: AgentSettingsNote,
    commands?: StepCommands,
  ): Promise<boolean> =>
    mayClose(writer, {
      ...(commands && { commands }),
      boot: await readBoot(),
      isFolderGone: (await realFolder(folder)) === undefined,
      inspect: inspectProcess,
    });

  const closeEnded = async (
    state: AgentSettingsState,
    concerns: (note: AgentSettingsNote) => boolean,
  ): Promise<AgentSettingsState> => {
    let next = state;
    for (const note of state.notes)
      if (!note.after && concerns(note) && (await isOver(note)))
        next = await close(next, note);
    return next;
  };

  const settle = async (
    state: AgentSettingsState,
  ): Promise<AgentSettingsState> => {
    const notes: AgentSettingsNote[] = [];
    for (const note of state.notes) {
      const isDone =
        note.after !== undefined &&
        ((await realFolder(note.folder)) === undefined ||
          isSettled(state, note, await readBelow(note.folder)));
      if (!isDone) notes.push(note);
    }
    return { ...state, notes };
  };

  const readLoaded = async (
    folder: string,
    state: AgentSettingsState,
    isNear: (note: AgentSettingsNote) => boolean,
    reach: 'loaded' | 'below',
  ): Promise<{
    readonly places: AgentSettingsPlaces;
    readonly own: AgentSettingsPlaces;
    readonly top: string;
    readonly below: FoundAgentSettings;
  }> => {
    const top = await gitTopOf(folder);
    const own = new Map([
      ...(await readLocalSettingsOfMainCheckout(folder, top)),
      ...(await readPlacesIn([folder, ...(top ? [top] : [])])),
    ]);
    const outer = await readPlacesIn(
      foldersFrom(folder).filter((each) =>
        state.notes.some((note) => covers(note, each)),
      ),
    );
    const returned =
      reach === 'below'
        ? await readPlacesIn(
            waitsForReturn(state)
              .filter(({ path }) => isPathInside(folder, path))
              .flatMap(({ path }) => foldersOfSettings(path)),
          )
        : new Map<string, AgentSettingsPlace>();
    const repositories = new Set(
      [...own.values()].map(({ repository }) => repository),
    );
    const mayBeBelow =
      reach === 'below' &&
      (state.notes.some(isNear) ||
        state.notAgreed.some(({ repository }) => repositories.has(repository)));
    const below = mayBeBelow
      ? await readBelow(folder)
      : {
          places: new Map<string, AgentSettingsPlace>(),
          complete: true,
          unread: [],
        };
    return {
      places: new Map([...own, ...outer, ...returned, ...below.places]),
      own,
      top: top ?? folder,
      below,
    };
  };

  return {
    open: ({ folder, process, contained, id = randomUUID() }) =>
      inTurn(async () => {
        const saved = await store.read();
        if (saved.notes.some((note) => note.id === id)) return id;
        const state = await settle(await closeEnded(saved, () => true));
        const real = await realpath(folder);
        const { places, complete, unread } = await readBelow(real);
        const before = Object.fromEntries(
          [...places].map(([path, now]) => [
            path,
            agreedBefore(state, path, now),
          ]),
        );
        const there = versionsIn(before);
        const waiting: AgentSettingsNote[] = [];
        for (const note of state.notes)
          if (
            note.folder === real &&
            !note.after &&
            (await waitsForRestart(note.writer, inspectProcess))
          )
            waiting.push(note);
        const note = joinWaiting(
          {
            id,
            folder: real,
            writer: {
              process,
              contained,
              boot: await readBoot(),
              ended: false,
              followsOthers: false,
            },
            searched: complete,
            unread,
            agreed: [],
            before,
          },
          waiting,
        );
        await store.write({
          ...state,
          notes: [
            ...state.notes.filter((each) => !waiting.includes(each)),
            note,
          ],
          known: withKnown(
            state.known,
            Object.values(before).flatMap(knownIn),
            MAX_KNOWN,
          ),
          ...withSeen(
            state,
            withoutReturned(state, there),
            (path) =>
              complete &&
              !there.some((each) => each.path === path) &&
              isPathInside(real, path) &&
              !unread.some((each) => isPathInside(each, path)) &&
              !isUnreadIn(before, path),
            MAX_VERSIONS,
          ),
        });
        return id;
      }),
    end: (id, commands) =>
      inTurn(async () => {
        const state = await store.read();
        const note = state.notes.find((each) => each.id === id);
        if (!note || note.after) return;
        if (await isOver(note, commands)) {
          await store.write(await close(state, note));
          return;
        }
        const ended = { ...note, writer: { ...note.writer, ended: true } };
        const others = state.notes.filter((each) => each !== note);
        const heir = (await waitsForRestart(ended.writer, inspectProcess))
          ? others.find(({ folder, after }) => !after && folder === note.folder)
          : undefined;
        await store.write({
          ...state,
          notes: heir
            ? others.map((each) =>
                each === heir ? joinWaiting(heir, [ended]) : each,
              )
            : [...others, ended],
        });
      }),
    isWatched: (folder) =>
      inTurn(async () => {
        const { notes, notAgreed, replaced } = await store.read();
        const real = (await realFolder(folder)) ?? folder;
        return (
          notAgreed.length > 0 ||
          waitsForReturn({ replaced }).length > 0 ||
          notes.some(
            (note) =>
              isPathInside(note.folder, real) ||
              isPathInside(real, note.folder),
          )
        );
      }),
    rules: readAgentSettingsRules,
    onClosed: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check: (folder, reach = 'below', reader = 'any') =>
      inTurn(async () => {
        const saved = await store.read();
        const real = await realFolder(folder);
        if (
          real === undefined ||
          (saved.notes.length === 0 &&
            saved.notAgreed.length === 0 &&
            waitsForReturn(saved).length === 0)
        )
          return { agreed: true };
        const isNear = (note: AgentSettingsNote): boolean =>
          isPathInside(note.folder, real) || isPathInside(real, note.folder);
        const state = await closeEnded(saved, isNear);
        if (reader === 'codex') {
          if (state !== saved) await store.write(state);
          const top = (await gitTopOf(real)) ?? real;
          const places = await readPlacesIn(foldersFrom(real, top));
          const changes = findChanges(state, places).filter(
            ({ path }) => !isReadByClaude(path),
          );
          return changes.length === 0
            ? { agreed: true }
            : {
                agreed: false,
                changes,
                unsearched: false,
                rules: { deny: [], ask: [] },
              };
        }
        const { places, own, top, below } = await readLoaded(
          real,
          state,
          isNear,
          reach,
        );
        const changes = findChanges(state, places).filter(
          ({ path }) => reader === 'any' || isReadByClaude(path),
        );
        const unsearched =
          reach === 'below' &&
          state.notes.some((note) => isNear(note) && lostSight(note, below));
        const notes = state.notes.filter(
          (note) =>
            !(
              reach === 'below' &&
              note.after &&
              below.complete &&
              isPathInside(real, note.folder) &&
              isSettled(state, note, { ...below, places })
            ),
        );
        if (state !== saved || notes.length !== state.notes.length)
          await store.write({ ...state, notes });
        return changes.length === 0 && !unsearched
          ? { agreed: true }
          : {
              agreed: false,
              changes,
              unsearched,
              rules: rulesFor(state.notes, own, changes, top),
            };
      }),
    agree: (shown) =>
      inTurn(async () => {
        const state = await store.read();
        const agreed = shown
          .filter(({ fingerprint }) => fingerprint !== UNREAD)
          .map(({ repository, name, fingerprint, path }) => ({
            repository,
            name,
            fingerprint,
            path,
          }));
        const places = await readPlacesIn(
          agreed.flatMap(({ path }) => foldersOfSettings(path)),
        );
        const seen = withSeen(state, agreed, () => false, MAX_VERSIONS);
        await store.write(
          await settle({
            ...state,
            notes: state.notes.map((note) => withAnswers(note, agreed, places)),
            known: withKnown(
              state.known,
              agreed.filter(({ fingerprint }) => fingerprint !== MISSING),
              MAX_KNOWN,
            ),
            notAgreed: without(state.notAgreed, agreed),
            seen: seen.seen,
            replaced: allowingReturn(seen.replaced, agreed),
          }),
        );
      }),
  };
}
