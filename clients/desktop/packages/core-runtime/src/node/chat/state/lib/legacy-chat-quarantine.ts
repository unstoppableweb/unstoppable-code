/**
 * A legacy chat snapshot no reader can recover (CAN-7851). When a scope's
 * tabs or archives file, and its `.bak`, both fail to parse or validate, the
 * scope's migration fails on every attempt and the format 4 sweep can never
 * finish. This module tells that case apart from a missing or unreadable
 * file, and sets such a family aside under a new name so the next migration
 * keeps its bytes as required recovery evidence and builds the scope from
 * whatever else it can read.
 *
 * It reads each file through the same streaming reader and validators the
 * migration uses, so a file is only ever called corrupt when migration would
 * reject it too. An errno other than ENOENT is never corrupt. Migration's own
 * loader must read the scope with the corrupt families set aside before any
 * of them is: journal records for chats only they held are then skipped and
 * counted (CAN-8009), and a journal that still can't be replayed keeps the
 * files where they are.
 */
import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { persistedFileRevision } from '@canopy/agent-transcript/chat-state/persisted-chat-state';
import type { ChatCoreMutation } from '@canopy/agent-transcript/chat-state/types';
import { isArchivedSnapshot, isChatTabsSnapshot } from './chat-state-snapshots';
import { fsyncDirectory } from '../../storage/directory-sync';
import { LegacyChatInput } from './legacy-chat-input';
import {
  loadLegacyChatMigrationSource,
  type LegacyChatScopePaths,
} from './legacy-chat-migration';
import { isErrnoException } from '../../../type-guards';

export type LegacyFamilyState = 'missing' | 'valid' | 'corrupt' | 'io';

/** What a scope's legacy snapshots read as, with a content-free fingerprint. */
export interface LegacyScopeProbe {
  /** `corrupt` when at least one family is corrupt and none reads as `io`. */
  readonly state: LegacyFamilyState;
  /** The corrupt families' primary paths. */
  readonly corrupt: readonly string[];
  /** A hash of the corrupt files' identity and times; never their bytes. */
  readonly fingerprint?: string;
  /**
   * `journal` when migration fails with the corrupt families set aside: the
   * journal can't be replayed without them, so they are never set aside.
   */
  readonly blocked?: 'journal';
}

/** What a failed legacy load learns about its corrupt snapshots. */
export type LegacyUnrecoverable =
  | { readonly kind: 'set_aside'; readonly fingerprint: string }
  | { readonly kind: 'journal' };

const QUARANTINE_SUFFIX = /\.unrecoverable-(\d+)$/;

type FileState = 'missing' | 'valid' | 'invalid' | 'io';

/** A snapshot's state, and the chats it holds when it is valid. */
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

/**
 * A filesystem errno such as ENOENT or EACCES. Node's own `ERR_*` codes, the
 * fatal UTF-8 decoder's among them, are about the bytes, not the disk.
 */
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
    if (isFilesystemError(error))
      return { state: error.code === 'ENOENT' ? 'missing' : 'io', chats: [] };
    return { state: 'invalid', chats: [] };
  }
}

/**
 * The chats a journal mutation makes known (created or removed), and the
 * groups of chat ids it refers to; a group resolves when any of its ids is
 * known.
 */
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

/** A journal mutation, where replay applies it, and the chats it refers to. */
interface JournalReference {
  readonly revision: number;
  readonly component: 'tabs' | 'archives' | 'runtime';
  readonly chatId?: string;
  readonly refers: ReadonlyArray<readonly string[]>;
}

/**
 * The chats and revision of the one file migration's own loader built a
 * family from, as its consumed sources name it: the primary or the `.bak`,
 * never both. A family it built from neither has no chats, at revision 0.
 */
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
  } catch {
    return { chats, revision: 0 };
  }
}

/**
 * How many journal mutations replay would apply to a chat that no readable
 * snapshot holds and the journal never creates: a chat only the set-aside
 * files held. Replay skips every one of them, and drops some (a runtime
 * patch, an archive's read state or removal) without counting them itself,
 * so this count is what the repository reports (CAN-8009). It mirrors
 * replay's own filter: a mutation at or below its component's snapshot
 * revision is never applied, and a runtime patch for a chat the journal
 * removes waits on that removal. A revision the journal repeats counts once,
 * as replay applies it once.
 */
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
    const value = await stat(file, { bigint: true });
    return `${basename(file)}:${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Writes an empty set-aside marker, refusing any target outside the probe's
 * own scratch folder so a probe never writes beside the user's files
 * (CAN-8009).
 */
export async function writeProbeMarker(
  scratch: string,
  target: string,
): Promise<void> {
  const resolved = resolve(target);
  if (!resolved.startsWith(resolve(scratch) + sep))
    throw new Error('A probe marker must stay inside its scratch folder');
  await writeFile(resolved, '');
}

/**
 * Reads the scope's tabs and archives families as migration would. The
 * journal family is never judged here: a journal that can't be replayed stays
 * a migration failure.
 */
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
      // Migration reads the scope as it will once the corrupt families are
      // set aside: each has its marker, in this probe's scratch folder only.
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

/**
 * Whether the scope's snapshots are unrecoverable, and whether setting them
 * aside would let the scope migrate.
 */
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
  for (const name of await readdir(dirname(path))) {
    if (!name.startsWith(prefix)) continue;
    const match = QUARANTINE_SUFFIX.exec(name);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return highest + 1;
}

/**
 * Sets aside each corrupt family, primary and `.bak`, as
 * `<file>.unrecoverable-<n>`, but only when the scope still probes corrupt
 * with exactly `expected` as its fingerprint. Returns whether it did. The
 * caller holds the scope's lease and loads the scope at once, so migration
 * copies the set-aside bytes into recovery evidence before anything else.
 */
export async function quarantineLegacyScope(
  paths: LegacyChatScopePaths,
  expected: string,
): Promise<boolean> {
  const probe = await probeLegacyScope(paths);
  if (probe.state !== 'corrupt' || probe.fingerprint !== expected) return false;
  for (const path of probe.corrupt) {
    const index = await nextIndex(path);
    for (const file of [path, `${path}.bak`]) {
      if ((await identity(file)) === undefined) continue;
      await rename(file, `${file}.unrecoverable-${index}`);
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
    await lstat(path);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Whether a family of the scope has a set-aside copy and a legacy file is
 * still on disk: a set-aside scope not yet reported (CAN-8009). Only names
 * are read.
 */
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

/**
 * The journal records a set-aside scope's migration skipped for chats only
 * its set-aside files held (CAN-8009). The repository takes it where a
 * format 4 scope's legacy files are removed, just before they go, so the
 * sweep, an ordinary open and a retry from any format all count the scope
 * once, from the set-aside copies and the files still on disk. Each family's
 * chats and revision come from the file migration's loader chose for it, so
 * a chat only a superseded `.bak` holds counts as lost, as replay skips it.
 * Undefined when neither family has a set-aside copy, or no legacy file is
 * left.
 */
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

/** Whether a legacy file name is a set-aside copy, and the name it came from. */
export function quarantinedSource(name: string): string | undefined {
  const match = QUARANTINE_SUFFIX.exec(name);
  return match ? name.slice(0, match.index) : undefined;
}
