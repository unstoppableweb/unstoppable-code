import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { persistedFileRevision } from '@canopy/agent-transcript/chat-state/persisted-chat-state';
import type { ChatCoreMutation } from '@canopy/agent-transcript/chat-state/types';
import { isArchivedSnapshot, isChatTabsSnapshot } from './chat-state-snapshots';
import {
  confinedFsFor,
  rethrowConfinementError,
} from '../../storage/confined-fs';
import { fsyncDirectory } from '../../storage/directory-sync';
import { LegacyChatInput } from './legacy-chat-input';
import {
  loadLegacyChatMigrationSource,
  type LegacyChatScopePaths,
} from './legacy-chat-migration';
import { isErrnoException } from '../../../type-guards';

export type LegacyFamilyState = 'missing' | 'valid' | 'corrupt' | 'io';

export interface LegacyScopeProbe {
  readonly state: LegacyFamilyState;
  readonly corrupt: readonly string[];
  readonly fingerprint?: string;
  readonly blocked?: 'journal';
}

export type LegacyUnrecoverable =
  | { readonly kind: 'set_aside'; readonly fingerprint: string }
  | { readonly kind: 'journal' };

const QUARANTINE_SUFFIX = /\.unrecoverable-(\d+)$/;

type FileState = 'missing' | 'valid' | 'invalid' | 'io';

interface FileRead {
  readonly state: FileState;
  readonly chats: readonly string[];
}

const tabsChats = (value: unknown): readonly string[] | undefined =>
  isChatTabsSnapshot(value) ? value.tabs.map((tab) => tab.id) : undefined;

const archivedChats = (value: unknown): readonly string[] | undefined =>
  isArchivedSnapshot(value)
    ? value.archived.map((entry) => entry.tab.id)
    : undefined;

function isFilesystemError(error: unknown): error is NodeJS.ErrnoException {
  return (
    isErrnoException(error) &&
    typeof error.code === 'string' &&
    /^E[A-Z0-9]+$/.test(error.code)
  );
}

function hasFilesystemCause(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    if (isFilesystemError(current)) return true;
    current =
      typeof current === 'object' && current !== null
        ? Reflect.get(current, 'cause')
        : undefined;
  }
  return false;
}

async function readState(
  input: LegacyChatInput,
  file: string,
  chatsOf: (value: unknown) => readonly string[] | undefined,
): Promise<FileRead> {
  try {
    const chats = chatsOf(await input.snapshot(file));
    return chats === undefined
      ? { state: 'invalid', chats: [] }
      : { state: 'valid', chats };
  } catch (error) {
    rethrowConfinementError(error);
    if (isFilesystemError(error))
      return { state: error.code === 'ENOENT' ? 'missing' : 'io', chats: [] };
    return { state: 'invalid', chats: [] };
  }
}

function mutationChats(mutation: ChatCoreMutation): {
  readonly known: readonly string[];
  readonly refers: ReadonlyArray<readonly string[]>;
} {
  switch (mutation.type) {
    case 'tab.created':
      return { known: [mutation.tab.id], refers: [] };
    case 'archive.upserted':
      return { known: [mutation.entry.tab.id], refers: [] };
    case 'tab.removed':
      return { known: [], refers: [[mutation.tabId]] };
    case 'archive.removed':
      return {
        known: [],
        refers: [[mutation.chatId, mutation.archiveEntryId]],
      };
    case 'tab.active_changed':
      return { known: [], refers: [[mutation.activeTabId]] };
    case 'tab.metadata_patched':
      return { known: [], refers: [[mutation.tabId]] };
    case 'tab.order_changed':
      return { known: [], refers: mutation.tabIds.map((id) => [id]) };
    case 'pending_question.upserted':
      return { known: [], refers: [[mutation.question.chatId]] };
    case 'archive.read_state_changed':
      return {
        known: [],
        refers: [[mutation.chatId, mutation.archiveEntryId]],
      };
    default:
      return { known: [], refers: [[mutation.chatId]] };
  }
}

interface JournalReference {
  readonly revision: number;
  readonly component: 'tabs' | 'archives' | 'runtime';
  readonly chatId?: string;
  readonly refers: ReadonlyArray<readonly string[]>;
}

async function chosenSnapshot(
  input: LegacyChatInput,
  consumed: ReadonlySet<string>,
  path: string,
  chatsOf: (value: unknown) => readonly string[] | undefined,
  validate: (value: unknown) => value is { revision?: number },
): Promise<{ readonly chats: readonly string[]; readonly revision: number }> {
  const file = [path, `${path}.bak`].find((name) => consumed.has(name));
  if (file === undefined) return { chats: [], revision: 0 };
  const { chats } = await readState(input, file, chatsOf);
  try {
    const value: unknown = await input.snapshot(file);
    return {
      chats,
      revision: validate(value) ? persistedFileRevision(value) : 0,
    };
  } catch (error) {
    rethrowConfinementError(error);
    return { chats, revision: 0 };
  }
}

async function lostChatRecords(
  input: LegacyChatInput,
  paths: LegacyChatScopePaths,
  readable: ReadonlySet<string>,
  familyRevisions: { readonly tabs: number; readonly archives: number },
): Promise<number> {
  const known = new Set(readable);
  const removed = new Set<string>();
  const references: JournalReference[] = [];
  const revisions = new Set<number>();
  try {
    for await (const record of input.journal(paths.journal, true)) {
      if (revisions.has(record.revision)) continue;
      revisions.add(record.revision);
      for (const mutation of record.mutations) {
        const chats = mutationChats(mutation);
        for (const id of chats.known) known.add(id);
        if (mutation.type === 'tab.removed') removed.add(mutation.tabId);
        const component: JournalReference['component'] =
          mutation.type === 'runtime.patched'
            ? 'runtime'
            : mutation.type.startsWith('archive.')
              ? 'archives'
              : 'tabs';
        references.push({
          revision: record.revision,
          component,
          ...(mutation.type === 'runtime.patched'
            ? { chatId: mutation.chatId }
            : {}),
          refers: chats.refers,
        });
      }
    }
  } catch (error) {
    if (isFilesystemError(error) && error.code === 'ENOENT') return 0;
    throw error;
  }
  return references.filter((reference) => {
    const applied =
      reference.component === 'runtime'
        ? reference.chatId === undefined || !removed.has(reference.chatId)
        : reference.revision >
          (reference.component === 'archives'
            ? familyRevisions.archives
            : familyRevisions.tabs);
    return (
      applied &&
      reference.refers.some((group) => !group.some((id) => known.has(id)))
    );
  }).length;
}

function familyState(primary: FileState, backup: FileState): LegacyFamilyState {
  if (primary === 'valid' || backup === 'valid') return 'valid';
  if (primary === 'io' || backup === 'io') return 'io';
  if (primary === 'missing' && backup === 'missing') return 'missing';
  return 'corrupt';
}

async function identity(file: string): Promise<string | undefined> {
  try {
    const value = await confinedFsFor(dirname(file)).stat(file, {
      bigint: true,
    });
    return `${basename(file)}:${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function writeProbeMarker(
  scratch: string,
  target: string,
): Promise<void> {
  const resolved = resolve(target);
  if (!resolved.startsWith(resolve(scratch) + sep))
    throw new Error('A probe marker must stay inside its scratch folder');
  await writeFile(resolved, '');
}

export async function probeLegacyScope(
  paths: LegacyChatScopePaths,
): Promise<LegacyScopeProbe> {
  const root = dirname(dirname(paths.tabs));
  await mkdir(root, { recursive: true });
  const scratch = await mkdtemp(join(root, '.chat-quarantine-probe-'));
  let input: LegacyChatInput | undefined;
  try {
    input = await LegacyChatInput.create(scratch);
    const families: Array<
      [string, (value: unknown) => readonly string[] | undefined]
    > = [
      [paths.tabs, tabsChats],
      [paths.archives, archivedChats],
    ];
    const corrupt: string[] = [];
    let io = false;
    for (const [path, chatsOf] of families) {
      const primary = await readState(input, path, chatsOf);
      const backup = await readState(input, `${path}.bak`, chatsOf);
      const state = familyState(primary.state, backup.state);
      if (state === 'io') io = true;
      if (state === 'corrupt') corrupt.push(path);
    }
    if (io) return { state: 'io', corrupt: [] };
    if (corrupt.length === 0) return { state: 'valid', corrupt };
    const setAside = join(scratch, 'set-aside');
    const without = (path: string): string =>
      corrupt.includes(path) ? join(setAside, basename(path)) : path;
    try {
      await mkdir(setAside, { recursive: true });
      for (const path of corrupt)
        await writeProbeMarker(
          scratch,
          join(setAside, `${basename(path)}.unrecoverable-0`),
        );
      await loadLegacyChatMigrationSource(input, {
        tabs: without(paths.tabs),
        archives: without(paths.archives),
        journal: paths.journal,
      });
    } catch (error) {
      rethrowConfinementError(error);
      if (hasFilesystemCause(error)) return { state: 'io', corrupt: [] };
      return { state: 'corrupt', corrupt, blocked: 'journal' };
    }
    const identities: string[] = [];
    for (const path of corrupt)
      for (const file of [path, `${path}.bak`]) {
        const value = await identity(file);
        if (value !== undefined) identities.push(value);
      }
    const fingerprint = createHash('sha256')
      .update(identities.sort().join('\n'))
      .digest('hex');
    return { state: 'corrupt', corrupt, fingerprint };
  } finally {
    await input?.close().catch(() => undefined);
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function unrecoverableLegacyScope(
  paths: LegacyChatScopePaths,
): Promise<LegacyUnrecoverable | undefined> {
  const probe = await probeLegacyScope(paths);
  if (probe.blocked === 'journal') return { kind: 'journal' };
  return probe.fingerprint === undefined
    ? undefined
    : { kind: 'set_aside', fingerprint: probe.fingerprint };
}

async function nextIndex(path: string): Promise<number> {
  const prefix = `${basename(path)}.`;
  let highest = 0;
  const folder = dirname(path);
  for (const name of await confinedFsFor(folder).readdir(folder)) {
    if (!name.startsWith(prefix)) continue;
    const match = QUARANTINE_SUFFIX.exec(name);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return highest + 1;
}

export async function quarantineLegacyScope(
  paths: LegacyChatScopePaths,
  expected: string,
): Promise<boolean> {
  const probe = await probeLegacyScope(paths);
  if (probe.state !== 'corrupt' || probe.fingerprint !== expected) return false;
  for (const path of probe.corrupt) {
    const files = confinedFsFor(dirname(path));
    const index = await nextIndex(path);
    for (const file of [path, `${path}.bak`]) {
      if ((await identity(file)) === undefined) continue;
      await files.rename(file, `${file}.unrecoverable-${index}`);
    }
    await fsyncDirectory(dirname(path));
  }
  return true;
}

async function hasSetAsideCopy(path: string): Promise<boolean> {
  try {
    return (await nextIndex(path)) > 1;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await confinedFsFor(dirname(path)).lstat(path);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function hasSetAsideFiles(
  paths: LegacyChatScopePaths,
): Promise<boolean> {
  let setAside = false;
  for (const path of [paths.tabs, paths.archives])
    if (await hasSetAsideCopy(path)) setAside = true;
  if (!setAside) return false;
  for (const path of [paths.tabs, paths.archives, paths.journal])
    for (const file of [path, `${path}.bak`])
      if (await exists(file)) return true;
  return false;
}

export async function setAsideLostRecords(
  paths: LegacyChatScopePaths,
): Promise<number | undefined> {
  if (!(await hasSetAsideFiles(paths))) return undefined;
  const root = dirname(dirname(paths.tabs));
  const scratch = await mkdtemp(join(root, '.chat-quarantine-probe-'));
  let input: LegacyChatInput | undefined;
  try {
    input = await LegacyChatInput.create(scratch);
    const source = await loadLegacyChatMigrationSource(input, paths);
    const consumed = new Set(source.consumedSources ?? []);
    const tabs = await chosenSnapshot(
      input,
      consumed,
      paths.tabs,
      tabsChats,
      isChatTabsSnapshot,
    );
    const archives = await chosenSnapshot(
      input,
      consumed,
      paths.archives,
      archivedChats,
      isArchivedSnapshot,
    );
    return await lostChatRecords(
      input,
      paths,
      new Set([...tabs.chats, ...archives.chats]),
      { tabs: tabs.revision, archives: archives.revision },
    );
  } finally {
    await input?.close().catch(() => undefined);
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function quarantinedSource(name: string): string | undefined {
  const match = QUARANTINE_SUFFIX.exec(name);
  return match ? name.slice(0, match.index) : undefined;
}
