import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import {
  access,
  chmod,
  constants,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import {
  dirname,
  extname,
  isAbsolute as isAbsolutePath,
  join,
  relative,
  sep,
} from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  getCoworkArtifactsIndexFilePath,
  getCoworkManagedSubdir,
} from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import {
  COWORK_HOME_WORKTREE_ID,
  DEFAULT_CHAT_PROJECT_ID,
  DEFAULT_CHAT_PROJECT_NAME,
  DEFAULT_COWORK_WORKSPACE_ID,
  STANDALONE_CHAT_PROJECT_ID,
  type CoworkWorkspaceSettings,
  type StandaloneProjectFile,
} from '@canopy/desktop-shared/types';
import {
  isValidId,
  isWindowsDeviceName,
} from '@canopy/core-runtime/node/identifiers';
import { hasMigrationRun, markMigrationRun } from './migrations';
import { scaffoldChatHistoryOnDaemon } from '../canopy-runtime/daemon-chat-history-route';
import {
  assertRealFolders,
  moveHistoryChatToDaemon,
  restoreRetiredHistory,
  type LegacyHistoryFolder,
} from './legacy-history-retirement';
import { relocateChatPluginDir } from './daemon-chat-plugin-route';
import {
  loadCoworkMigrationMapCache,
  readCoworkMigrationMap,
  writeCoworkMigrationMap,
} from './cowork-migration-map';
import {
  getChatProjectChatTabsFilePath,
  getChatProjectDir,
  getChatProjectHistoryDir,
  getChatProjectsFilePath,
  getStandaloneChatDir,
  getWorkspaceChatTabsFilePath,
  getWorkspaceDir,
  getWorkspaceHomeDir,
  getWorkspacesRootDir,
} from './paths';
import { recordMigratedCoworkWorkspace } from './cowork-workspace-records';
import { readStandaloneProjectFile } from './standalone-project-state';
import { ensureAgentsMdSymlink } from './instruction-files';
import { logMainProcessWarn } from './main-process-logging';
import { isErrnoException, isRecord } from './type-guards';
import {
  hasV2ChatStorage,
  noteCoworkTabsPayload,
  noteLateCoworkTabs,
  setAwaitedCoworkTabs,
  wereCoworkTabsConverted,
} from './cowork-late-tabs';

export const COWORK_WORKSPACES_MIGRATION_KEY = 'cowork_workspaces';
const COWORK_DEFAULT_WORKSPACE_ID = DEFAULT_COWORK_WORKSPACE_ID;

class LegacyProjectRefusedError extends Error {}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

async function lstatIfPresent(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function ensureRealFolder(path: string, mode?: number): Promise<void> {
  const root = getWorkspacesRootDir();
  const below = relativeInside(root, path);
  if (below === null) throw new Error('Not a folder of a workspace');
  const levels = below === '' ? [] : below.split(sep);
  for (let depth = 0; depth <= levels.length; depth += 1) {
    const folder = join(root, ...levels.slice(0, depth));
    if ((await lstatIfPresent(folder)) === null) {
      const options = depth === levels.length && mode ? { mode } : {};
      await mkdir(folder, { ...options, recursive: depth === 0 }).catch(
        (error: unknown) => {
          if (!isErrnoException(error) || error.code !== 'EEXIST') throw error;
        },
      );
    }
    if (!(await lstat(folder)).isDirectory())
      throw new LegacyProjectRefusedError(
        'A folder in the workspace is a link or no folder.',
      );
  }
}

async function contentHash(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

async function isSameFile(left: string, right: string): Promise<boolean> {
  const a = await lstat(left, { bigint: true });
  const b = await lstat(right, { bigint: true });
  if (!a.isFile() || !b.isFile()) return false;
  if (a.dev === b.dev && a.ino === b.ino) return true;
  return (
    a.size === b.size &&
    (await contentHash(left)) === (await contentHash(right))
  );
}

async function publishFile(
  temp: string,
  destination: string,
): Promise<boolean> {
  try {
    await link(temp, destination);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'EEXIST') return false;
    if ((await lstatIfPresent(destination)) !== null) return false;
    await rename(temp, destination);
  }
  await flushDirectory(dirname(destination));
  return true;
}

async function withTempFile<T>(
  destination: string,
  run: (temp: string) => Promise<T>,
): Promise<T> {
  const temp = join(dirname(destination), `.${randomUUID()}.migrate-tmp`);
  try {
    return await run(temp);
  } finally {
    await rm(temp, { force: true });
  }
}

async function flushFile(path: string): Promise<void> {
  const file = await open(path, 'r+').catch(() => open(path, 'r'));
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function placeFile(
  source: string,
  destination: string,
): Promise<boolean> {
  try {
    await link(source, destination);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'EEXIST') return false;
  }
  return withTempFile(destination, async (temp) => {
    await copyFile(source, temp, constants.COPYFILE_EXCL);
    await flushFile(temp);
    return publishFile(temp, destination);
  });
}

async function moveEntry(source: string, destination: string): Promise<number> {
  const info = await lstatIfPresent(source);
  if (info === null) return 0;
  await ensureRealFolder(dirname(destination));
  const there = await lstatIfPresent(destination);
  if (info.isSymbolicLink()) {
    const target = await readlink(source);
    if (
      there !== null ||
      !isAbsolutePath(target) ||
      relativeInside(getStandaloneChatDir(), target) !== null
    )
      return 1;
    try {
      await rename(source, destination);
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'EXDEV') throw error;
      return 1;
    }
    return 0;
  }
  if (info.isDirectory()) {
    if (there === null) {
      try {
        await rename(source, destination);
        return 0;
      } catch (error) {
        if (!isErrnoException(error) || error.code !== 'EXDEV') throw error;
      }
      await ensureRealFolder(destination, (info.mode & 0o777) | 0o700);
    } else if (!there.isDirectory()) return 1;
    const left = await moveFolderEntries(source, destination);
    await removeIfEmpty(source);
    return left;
  }
  if (!info.isFile()) return 1;
  if (there === null) await placeFile(source, destination);
  if (!(await isSameFile(source, destination))) return 1;
  await unlink(source);
  return 0;
}

async function moveFolderEntries(
  sourceDir: string,
  destinationDir: string,
  except: readonly string[] = [],
): Promise<number> {
  if (!(await lstat(sourceDir)).isDirectory()) return 1;
  let left = 0;
  for (const name of await readdir(sourceDir))
    if (!except.includes(name))
      left += await moveEntry(
        join(sourceDir, name),
        join(destinationDir, name),
      );
  return left;
}

async function writeFileAtomic(
  filePath: string,
  content: string,
  expected?: string | null,
): Promise<void> {
  const tempPath = `${filePath}.${randomUUID()}.migrate-tmp`;
  await writeFile(tempPath, content, {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });
  if (expected !== undefined && (await readIfPresent(filePath)) !== expected) {
    await rm(tempPath, { force: true });
    throw new Error('A legacy file changed while it was rewritten');
  }
  await flushFile(tempPath);
  await rename(tempPath, filePath);
  await flushDirectory(dirname(filePath));
}

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function readExactText(path: string): Promise<string | null> {
  const bytes = await readFile(path);
  return isUtf8(bytes) ? bytes.toString('utf8') : null;
}

async function removeIfEmpty(path: string): Promise<void> {
  if ((await lstatIfPresent(path))?.isDirectory() !== true) return;
  try {
    await rmdir(path);
  } catch (error) {
    const code = isErrnoException(error) ? error.code : undefined;
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOENT') {
      throw error;
    }
  }
}

async function listDirectoryNames(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return [];
    throw error;
  }
}

function relativeInside(parent: string, child: string): string | null {
  const rel = relative(parent, child);
  if (rel === '') {
    return '';
  }
  if (rel.startsWith('..') || isAbsolutePath(rel)) {
    return null;
  }
  return rel;
}

function rewriteLegacyProjectPath(
  path: string,
  legacyProjectDir: string,
  home: string,
): string {
  if (!isAbsolutePath(path)) {
    return path;
  }

  const workspaceDir = join(legacyProjectDir, 'workspace');
  const attachmentsDir = join(workspaceDir, 'attachments');
  const notesDir = join(workspaceDir, 'notes');
  const promptsDir = join(workspaceDir, 'prompts');
  const artifactsDir = join(workspaceDir, 'artifacts');

  const inAttachments = relativeInside(attachmentsDir, path);
  if (inAttachments !== null) {
    return join(getCoworkManagedSubdir(home, 'attachments'), inAttachments);
  }
  const inNotes = relativeInside(notesDir, path);
  if (inNotes !== null) {
    return join(getCoworkManagedSubdir(home, 'notes'), inNotes);
  }
  const inPrompts = relativeInside(promptsDir, path);
  if (inPrompts !== null) {
    return join(getCoworkManagedSubdir(home, 'prompts'), inPrompts);
  }
  const inArtifacts = relativeInside(artifactsDir, path);
  if (inArtifacts !== null) {
    return join(home, inArtifacts);
  }
  const inProject = relativeInside(legacyProjectDir, path);
  if (inProject !== null) {
    return join(home, inProject);
  }
  return path;
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function rewriteMessageRecord(
  message: Record<string, unknown>,
  rewrite: (path: string) => string,
): Record<string, unknown> {
  return {
    ...message,
    attachmentPaths: isUnknownArray(message.attachmentPaths)
      ? message.attachmentPaths.map((entry) =>
          typeof entry === 'string' ? rewrite(entry) : entry,
        )
      : message.attachmentPaths,
    attachmentPromptContexts: isUnknownArray(message.attachmentPromptContexts)
      ? message.attachmentPromptContexts.map((entry) =>
          isRecord(entry) && typeof entry.attachmentPath === 'string'
            ? { ...entry, attachmentPath: rewrite(entry.attachmentPath) }
            : entry,
        )
      : message.attachmentPromptContexts,
  };
}

function rewriteTabRecord(
  tab: Record<string, unknown>,
  rewrite: (path: string) => string,
): Record<string, unknown> {
  return {
    ...tab,
    filePath:
      typeof tab.filePath === 'string' ? rewrite(tab.filePath) : tab.filePath,
    pendingRevertAttachmentPath:
      typeof tab.pendingRevertAttachmentPath === 'string'
        ? rewrite(tab.pendingRevertAttachmentPath)
        : tab.pendingRevertAttachmentPath,
    messages: isUnknownArray(tab.messages)
      ? tab.messages.map((message) =>
          isRecord(message) ? rewriteMessageRecord(message, rewrite) : message,
        )
      : tab.messages,
  };
}

function rewriteChatTabsFileRecord(
  record: Record<string, unknown>,
  rewrite: (path: string) => string,
): Record<string, unknown> {
  return {
    ...record,
    tabs: isUnknownArray(record.tabs)
      ? record.tabs.map((tab) =>
          isRecord(tab) ? rewriteTabRecord(tab, rewrite) : tab,
        )
      : record.tabs,
  };
}

function isChatTabsFileRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    value.version === 1 &&
    isUnknownArray(value.tabs) &&
    typeof value.activeTabId === 'string'
  );
}

const FILE_CHOICES: ReadonlySet<string> = new Set([
  'version',
  'revision',
  'activeTabId',
  'lastActiveEditableChatId',
  'lastActiveChatProvider',
]);

function idOf(value: unknown, key: string): string | null {
  const id = isRecord(value) ? value[key] : undefined;
  return typeof id === 'string' ? id : null;
}

function holdsAll(held: unknown, items: unknown): boolean {
  if (!isUnknownArray(held) || !isUnknownArray(items))
    return isDeepStrictEqual(held, items);
  const byId = new Map(held.map((item) => [idOf(item, 'id'), item]));
  return items.every((item) => {
    const id = idOf(item, 'id');
    return id === null
      ? held.some((other) => isDeepStrictEqual(other, item))
      : isDeepStrictEqual(byId.get(id), item);
  });
}

function holdsTab(holder: unknown, tab: unknown): boolean {
  if (!isRecord(holder) || !isRecord(tab))
    return isDeepStrictEqual(holder, tab);
  return Object.entries(tab).every(([field, value]) =>
    field === 'messages'
      ? holdsAll(holder.messages, value)
      : isDeepStrictEqual(holder[field], value),
  );
}

function mergeById(
  destination: unknown,
  source: unknown,
  key: string,
  holds: (holder: unknown, item: unknown) => boolean,
): unknown[] | null {
  const merged = isUnknownArray(destination) ? [...destination] : [];
  for (const item of isUnknownArray(source) ? source : []) {
    const id = idOf(item, key);
    const same = merged.filter((other) =>
      id === null ? isDeepStrictEqual(other, item) : idOf(other, key) === id,
    );
    if (same.length === 0) merged.push(item);
    else if (!same.some((other) => holds(other, item))) return null;
  }
  return merged;
}

function mergeChatTabsRecords(
  destination: Record<string, unknown>,
  source: Record<string, unknown>,
): Record<string, unknown> | null {
  const tabs = mergeById(destination.tabs, source.tabs, 'id', holdsTab);
  const questions = mergeById(
    destination.pendingQuestions,
    source.pendingQuestions,
    'requestId',
    isDeepStrictEqual,
  );
  if (tabs === null || questions === null) return null;
  const merged: Record<string, unknown> = { ...source, ...destination, tabs };
  if (questions.length > 0) merged.pendingQuestions = questions;
  const kept = Object.entries(source).every(
    ([field, value]) =>
      field === 'tabs' ||
      field === 'pendingQuestions' ||
      FILE_CHOICES.has(field) ||
      isDeepStrictEqual(merged[field], value),
  );
  return kept ? merged : null;
}

function rewritePinnedContextArray(
  value: unknown,
  rewrite: (path: string) => string,
): unknown {
  if (!isUnknownArray(value)) {
    return value;
  }
  return value.map((entry) =>
    isRecord(entry) && typeof entry.path === 'string'
      ? { ...entry, path: rewrite(entry.path) }
      : entry,
  );
}

function rewriteChatMetaRecord(
  record: Record<string, unknown>,
  rewrite: (path: string) => string,
): Record<string, unknown> {
  return {
    ...record,
    pinnedContext: rewritePinnedContextArray(record.pinnedContext, rewrite),
  };
}

function rewriteConversationRecord(
  record: Record<string, unknown>,
  rewrite: (path: string) => string,
): Record<string, unknown> {
  return {
    ...record,
    tab: isRecord(record.tab)
      ? rewriteTabRecord(record.tab, rewrite)
      : record.tab,
  };
}

async function rewriteJsonFileInPlace(
  filePath: string,
  transform: (record: Record<string, unknown>) => Record<string, unknown>,
  shared = false,
): Promise<void> {
  let raw: string | null;
  try {
    raw = await readExactText(filePath);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return;
    }
    return;
  }
  if (raw === null) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isRecord(parsed)) {
    return;
  }
  const rewritten = `${JSON.stringify(transform(parsed), null, 2)}\n`;
  if (rewritten === raw) return;
  await writeFileAtomic(filePath, rewritten, shared ? raw : undefined);
}

async function readLegacyProjectsIndexEntries(): Promise<
  Array<{ id: string; name: string }>
> {
  try {
    const raw = await readFile(getChatProjectsFilePath(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.projects)
    ) {
      return [];
    }
    const result: Array<{ id: string; name: string }> = [];
    for (const entry of parsed.projects) {
      if (
        isRecord(entry) &&
        typeof entry.id === 'string' &&
        typeof entry.name === 'string'
      ) {
        result.push({ id: entry.id, name: entry.name });
      }
    }
    return result;
  } catch {
    return [];
  }
}

async function listOrderedLegacyProjectIds(): Promise<{
  legacyIds: string[];
  fallbackNameById: Map<string, string>;
  complete: boolean;
}> {
  const fallbackNameById = new Map<string, string>();
  for (const entry of await readLegacyProjectsIndexEntries()) {
    fallbackNameById.set(entry.id, entry.name);
  }

  const defaultExists =
    (await lstatIfPresent(getChatProjectDir(DEFAULT_CHAT_PROJECT_ID))) !== null;

  const projects = join(getStandaloneChatDir(), 'projects');
  const names = await listDirectoryNames(projects).catch(() => null);
  const reachable =
    (await pathExists(getStandaloneChatDir())) &&
    ((await lstatIfPresent(projects)) === null || (await pathExists(projects)));
  const dirIds = new Set(names);
  for (const id of Array.from(fallbackNameById.keys())) {
    if (id !== DEFAULT_CHAT_PROJECT_ID) {
      dirIds.add(id);
    }
  }

  const otherIds = Array.from(dirIds).sort((left, right) =>
    left.localeCompare(right),
  );

  return {
    legacyIds: defaultExists
      ? [DEFAULT_CHAT_PROJECT_ID, ...otherIds]
      : otherIds,
    fallbackNameById,
    complete: names !== null && reachable,
  };
}

function candidateWorkspaceId(legacyId: string): string {
  return legacyId === DEFAULT_CHAT_PROJECT_ID
    ? COWORK_DEFAULT_WORKSPACE_ID
    : legacyId;
}

function buildCoworkSettings(
  projectFile: StandaloneProjectFile | null,
  legacyProjectId: string,
): CoworkWorkspaceSettings | undefined {
  if (!projectFile) {
    return legacyProjectId === DEFAULT_CHAT_PROJECT_ID
      ? { archiveRetentionDays: null }
      : undefined;
  }

  return {
    createdAt: projectFile.createdAt,
    description: projectFile.description,
    defaultModel: projectFile.defaultModel,
    defaultPresetId: projectFile.defaultPresetId,
    presets: projectFile.presets,
    archiveRetentionDays:
      projectFile.settings?.archiveRetentionDays !== undefined
        ? projectFile.settings.archiveRetentionDays
        : legacyProjectId === DEFAULT_CHAT_PROJECT_ID
          ? null
          : undefined,
  };
}

class LegacyTabsRefusedError extends LegacyProjectRefusedError {}

const NEWER_CHAT_STORAGE =
  'The workspace has newer chat storage, which the old chats cannot join.';

async function moveChatTabs(
  legacyId: string,
  workspaceId: string,
  legacyProjectDir: string,
  home: string,
): Promise<void> {
  const source = getChatProjectChatTabsFilePath(legacyId);
  const destination = getWorkspaceChatTabsFilePath(
    workspaceId,
    COWORK_HOME_WORKTREE_ID,
  );

  if ((await lstatIfPresent(source)) === null) return;

  const rewrite = (path: string): string =>
    rewriteLegacyProjectPath(path, legacyProjectDir, home);

  let sourceRaw: string | null;
  try {
    sourceRaw = await readExactText(source);
  } catch {
    throw new LegacyProjectRefusedError(
      'The old chat tabs file cannot be read.',
    );
  }

  let sourceParsed: unknown = null;
  try {
    sourceParsed = JSON.parse(sourceRaw ?? '');
  } catch {}

  if (sourceRaw === null || !isChatTabsFileRecord(sourceParsed)) {
    throw new LegacyTabsRefusedError('The old chat tabs file is damaged.');
  }

  const rewrittenSource: unknown = JSON.parse(
    JSON.stringify(rewriteChatTabsFileRecord(sourceParsed, rewrite)),
  );
  if (!isChatTabsFileRecord(rewrittenSource))
    throw new LegacyTabsRefusedError('The old chat tabs file is damaged.');

  if (await hasV2ChatStorage(workspaceId, COWORK_HOME_WORKTREE_ID)) {
    if (
      (isUnknownArray(rewrittenSource.tabs) &&
        rewrittenSource.tabs.length === 0) ||
      (await wereCoworkTabsConverted(legacyId, workspaceId, sourceRaw))
    )
      return;
    throw new LegacyTabsRefusedError(NEWER_CHAT_STORAGE);
  }

  await ensureRealFolder(dirname(destination));
  const destinationInfo = await lstatIfPresent(destination);
  if (destinationInfo !== null && !destinationInfo.isFile())
    throw new LegacyTabsRefusedError(
      'The chat tabs file of the workspace is a link or no file.',
    );
  const destinationRaw =
    destinationInfo === null ? null : await readExactText(destination);
  delete rewrittenSource.revision;
  let payload = `${JSON.stringify(rewrittenSource, null, 2)}\n`;
  if (destinationInfo !== null) {
    let there: unknown = null;
    try {
      there = JSON.parse(destinationRaw ?? '');
    } catch {}
    if (!isChatTabsFileRecord(there))
      throw new LegacyTabsRefusedError(
        'The chat tabs file of the workspace is damaged.',
      );
    const merged = mergeChatTabsRecords(there, rewrittenSource);
    if (merged === null)
      throw new LegacyTabsRefusedError(
        'The workspace has another version of an old chat.',
      );
    payload = isDeepStrictEqual(merged, there)
      ? (destinationRaw ?? '')
      : `${JSON.stringify(merged, null, 2)}\n`;
  }

  const assertSourceUnchanged = async (): Promise<void> => {
    if ((await readIfPresent(source)) !== sourceRaw)
      throw new Error('The legacy chat tabs changed while they were moved');
  };
  await assertSourceUnchanged();
  await noteLateCoworkTabs(workspaceId);
  await noteCoworkTabsPayload(legacyId, sourceRaw, payload);
  if (payload !== destinationRaw)
    await writeFileAtomic(destination, payload, destinationRaw);
  await ensureRealFolder(dirname(destination));
  if (
    !(await lstat(destination)).isFile() ||
    (await readIfPresent(destination)) !== payload
  )
    throw new Error('The chat tabs file changed while it was written');
  if (await hasV2ChatStorage(workspaceId, COWORK_HOME_WORKTREE_ID))
    throw new LegacyTabsRefusedError(NEWER_CHAT_STORAGE);
  await assertSourceUnchanged();
  await unlink(source);
}

function legacyHistoryFolder(
  legacyId: string,
  legacyProjectDir: string,
): LegacyHistoryFolder {
  return {
    historyDir: getChatProjectHistoryDir(legacyId),
    parents: [
      getStandaloneChatDir(),
      ...(legacyId === DEFAULT_CHAT_PROJECT_ID
        ? []
        : [join(getStandaloneChatDir(), 'projects')]),
      legacyProjectDir,
    ],
  };
}

async function moveOneHistoryChat(
  legacyId: string,
  workspaceId: string,
  chatId: string,
  legacyProjectDir: string,
  home: string,
): Promise<void> {
  if (
    ![legacyId, workspaceId, chatId].every(
      (id) => isValidId(id) && !isWindowsDeviceName(id),
    )
  )
    throw new Error('Invalid archive identifier');
  const sourceDir = join(getChatProjectHistoryDir(legacyId), chatId);
  if (!(await pathExists(sourceDir))) {
    return;
  }

  const legacy = legacyHistoryFolder(legacyId, legacyProjectDir);
  await assertRealFolders([...legacy.parents, legacy.historyDir, sourceDir]);
  for (const file of ['meta.json', 'conversation.json']) {
    const info = await lstat(join(sourceDir, file)).catch((error: unknown) => {
      if (isErrnoException(error) && error.code === 'ENOENT') return null;
      throw error;
    });
    if (info && (!info.isFile() || info.nlink !== 1))
      throw new Error('Unsafe legacy history file');
  }

  const rewrite = (path: string): string =>
    rewriteLegacyProjectPath(path, legacyProjectDir, home);

  await rewriteJsonFileInPlace(
    join(sourceDir, 'meta.json'),
    (record) => rewriteChatMetaRecord(record, rewrite),
    true,
  );
  await rewriteJsonFileInPlace(
    join(sourceDir, 'conversation.json'),
    (record) => rewriteConversationRecord(record, rewrite),
    true,
  );

  await moveHistoryChatToDaemon({ workspaceId, legacyId, chatId }, legacy);
}

export async function moveHistoryDirs(
  legacyId: string,
  workspaceId: string,
  legacyProjectDir: string,
  home: string,
): Promise<number> {
  const historyDir = getChatProjectHistoryDir(legacyId);
  if ((await lstatIfPresent(historyDir)) === null) return 0;
  const waiting = new Set<string>();
  try {
    const restored = await restoreRetiredHistory(
      legacyHistoryFolder(legacyId, legacyProjectDir),
    );
    for (const chatId of restored) waiting.add(chatId);
    for (const entry of await readdir(historyDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) waiting.add(entry.name);
      if (!entry.isDirectory()) continue;
      if (waiting.has(entry.name)) continue;
      await moveOneHistoryChat(
        legacyId,
        workspaceId,
        entry.name,
        legacyProjectDir,
        home,
      ).catch(() => waiting.add(entry.name));
    }
    await removeIfEmpty(historyDir);
  } catch {
    return Math.max(waiting.size, 1);
  }
  return waiting.size;
}

async function allocateNonCollidingName(
  dir: string,
  name: string,
): Promise<string> {
  const ext = extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  let candidate = name;
  for (
    let suffix = 2;
    (await lstatIfPresent(join(dir, candidate))) !== null;
    suffix += 1
  )
    candidate = `${base}-migrated-${suffix}${ext}`;
  return candidate;
}

async function moveArtifactsToHomeRoot(
  artifactsDir: string,
  home: string,
): Promise<{ renames: Map<string, string>; left: number }> {
  const renames = new Map<string, string>();
  let left = 0;
  const folder = await lstatIfPresent(artifactsDir);
  if (folder === null) return { renames, left };
  if (!folder.isDirectory()) return { renames, left: 1 };
  for (const name of await readdir(artifactsDir)) {
    const source = join(artifactsDir, name);
    const info = await lstat(source);
    const place = join(home, name);
    const there = await lstatIfPresent(place);
    const newName =
      there === null ||
      info.isSymbolicLink() ||
      (await isSameFile(source, place))
        ? name
        : await allocateNonCollidingName(home, name);
    if (newName !== name) renames.set(name, newName);
    left += await moveEntry(source, join(home, newName));
  }
  await removeIfEmpty(artifactsDir);
  return { renames, left };
}

function rewriteArtifactIndexItems(
  record: Record<string, unknown>,
  renames: Map<string, string>,
): Record<string, unknown> {
  if (!isRecord(record.items)) {
    return record;
  }
  const items: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(record.items)) {
    if (isRecord(value) && typeof value.relativePath === 'string') {
      const renamed = renames.get(value.relativePath);
      items[id] = renamed ? { ...value, relativePath: renamed } : value;
    } else {
      items[id] = value;
    }
  }
  return { ...record, items };
}

const ARTIFACTS_INDEX_NAME = 'artifacts-index.json';

async function moveLegacyLayout(from: string, home: string): Promise<number> {
  const workspaceDir = join(from, 'workspace');
  const workspace = await lstatIfPresent(workspaceDir);
  let left = 0;
  let renames = new Map<string, string>();
  if (workspace?.isDirectory() === true) {
    for (const name of ['notes', 'prompts', 'attachments'] as const) {
      const source = join(workspaceDir, name);
      left += await moveEntry(source, getCoworkManagedSubdir(home, name));
    }
    const artifacts = await moveArtifactsToHomeRoot(
      join(workspaceDir, 'artifacts'),
      home,
    );
    left += artifacts.left;
    ({ renames } = artifacts);
  }

  const index = join(from, ARTIFACTS_INDEX_NAME);
  const newIndex = getCoworkArtifactsIndexFilePath(home);
  if ((await lstatIfPresent(newIndex)) === null) {
    if (renames.size === 0) await moveEntry(index, newIndex);
    else await writeRenamedIndex(index, newIndex, renames);
  }
  if (workspace?.isDirectory() === true) await removeIfEmpty(workspaceDir);
  return left;
}

async function writeRenamedIndex(
  index: string,
  newIndex: string,
  renames: Map<string, string>,
): Promise<void> {
  if ((await lstatIfPresent(index))?.isFile() !== true) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readExactText(index)) ?? '');
  } catch {
    return;
  }
  if (!isRecord(parsed)) return;
  const content = `${JSON.stringify(rewriteArtifactIndexItems(parsed, renames), null, 2)}\n`;
  await ensureRealFolder(dirname(newIndex));
  await withTempFile(newIndex, async (temp) => {
    await writeFile(temp, content, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    await flushFile(temp);
    await publishFile(temp, newIndex);
  });
}

const NEVER_MOVED = [
  'history',
  ARTIFACTS_INDEX_NAME,
  'chat-tabs.json',
  'derived',
  '.git',
  'project.json',
];

async function moveProjectFolder(
  legacyId: string,
  legacyProjectDir: string,
  home: string,
): Promise<number> {
  let left = 0;
  await assertProjectIsOurs(legacyId, legacyProjectDir);
  const old = await lstatIfPresent(legacyProjectDir);
  if (old !== null) {
    if ((await lstatIfPresent(home)) === null) {
      const mode = (old.mode & 0o777) | 0o700;
      await ensureRealFolder(home, mode);
      await chmod(home, mode);
    }
    await ensureRealFolder(home);
    left += await moveLegacyLayout(legacyProjectDir, home);
    const agents = await lstatIfPresent(join(legacyProjectDir, 'AGENTS.md'));
    left += await moveFolderEntries(legacyProjectDir, home, [
      ...NEVER_MOVED,
      ...(agents?.isSymbolicLink() ? ['AGENTS.md'] : []),
    ]);
  } else if ((await lstatIfPresent(home)) !== null) {
    await ensureRealFolder(home);
    left += await moveLegacyLayout(home, home);
  } else return left;

  try {
    await ensureAgentsMdSymlink(home);
  } catch {}
  return left;
}

async function moveChatPluginsDir(
  legacyId: string,
  workspaceId: string,
): Promise<void> {
  await relocateChatPluginDir(
    [STANDALONE_CHAT_PROJECT_ID, legacyId],
    [workspaceId, COWORK_HOME_WORKTREE_ID],
    'merge',
  );
}

async function assertProjectIsOurs(
  legacyId: string,
  legacyProjectDir: string,
): Promise<void> {
  for (const folder of legacyHistoryFolder(legacyId, legacyProjectDir)
    .parents) {
    const info = await lstatIfPresent(folder);
    if (info === null) return;
    if (info.isDirectory()) continue;
    const what =
      folder === legacyProjectDir
        ? 'The old project folder'
        : 'A folder above the old project';
    throw new LegacyProjectRefusedError(
      `${what} is ${info.isSymbolicLink() ? 'a link' : 'not a folder'}. Put the real folder in its place.`,
    );
  }
  const workspace = join(legacyProjectDir, 'workspace');
  for (const name of ['', 'notes', 'prompts', 'attachments', 'artifacts'])
    if ((await lstatIfPresent(join(workspace, name)))?.isSymbolicLink())
      throw new LegacyProjectRefusedError(
        'A folder in the old project is a link. Put the real folder in its place.',
      );
  await access(
    dirname(legacyProjectDir),
    constants.W_OK | constants.X_OK,
  ).catch(() => {
    throw new LegacyProjectRefusedError(
      'The folder above the old project does not allow changes.',
    );
  });
}

async function mayBringChats(legacyId: string): Promise<boolean> {
  try {
    if (!(await stat(getChatProjectDir(legacyId))).isDirectory()) return true;
    return (
      (await lstatIfPresent(getChatProjectChatTabsFilePath(legacyId))) !== null
    );
  } catch {
    return true;
  }
}

async function removeEmptyProjectFolder(legacyId: string): Promise<void> {
  await removeIfEmpty(getChatProjectDir(legacyId)).catch(() => undefined);
}

async function migrateOneProject(
  legacyId: string,
  fallbackName: string | undefined,
  awaited: Map<string, string>,
): Promise<{ workspaceId: string; waiting: number; left: number }> {
  const legacyProjectDir = getChatProjectDir(legacyId);

  const projectFile = await readStandaloneProjectFile(legacyId);
  const workspaceId = await recordMigratedCoworkWorkspace({
    source: 'legacy_cowork_migration',
    legacyId,
    candidateId: candidateWorkspaceId(legacyId),
    name:
      legacyId === DEFAULT_CHAT_PROJECT_ID
        ? DEFAULT_CHAT_PROJECT_NAME
        : projectFile?.name?.trim() || fallbackName?.trim() || legacyId,
    color: projectFile?.color,
    cowork: buildCoworkSettings(projectFile, legacyId),
  });
  if (awaited.has(legacyId)) awaited.set(legacyId, workspaceId);
  const home = getWorkspaceHomeDir(workspaceId);

  await assertProjectIsOurs(legacyId, legacyProjectDir);
  await scaffoldChatHistoryOnDaemon({ workspaceId });
  await moveChatTabs(legacyId, workspaceId, legacyProjectDir, home);
  awaited.delete(legacyId);
  const waiting = await moveHistoryDirs(
    legacyId,
    workspaceId,
    legacyProjectDir,
    home,
  );
  const left = await moveProjectFolder(legacyId, legacyProjectDir, home);
  await moveChatPluginsDir(legacyId, workspaceId);

  return { workspaceId, waiting, left };
}

async function retryWaitingArchives(
  legacyId: string,
  workspaceId: string,
): Promise<number> {
  if ((await lstatIfPresent(getChatProjectHistoryDir(legacyId))) === null)
    return 0;
  if (await pathExists(getWorkspaceDir(workspaceId)))
    await scaffoldChatHistoryOnDaemon({ workspaceId });
  else throw new Error('The workspace of the waiting archives is gone');
  return moveHistoryDirs(
    legacyId,
    workspaceId,
    getChatProjectDir(legacyId),
    getWorkspaceHomeDir(workspaceId),
  );
}

function reportWaiting(legacyId: string, archives: number): void {
  logMainProcessWarn('[cowork-migration] Legacy archives wait', {
    legacyId,
    archives,
  });
}

async function finalizeStandaloneChatTree(): Promise<void> {
  const standaloneDir = getStandaloneChatDir();
  const index = getChatProjectsFilePath();
  const retired = `${index}.migrated`;
  if (
    (await lstatIfPresent(standaloneDir))?.isDirectory() === true &&
    (await lstatIfPresent(index)) !== null &&
    (await lstatIfPresent(retired)) === null
  )
    await rename(index, retired);
  await removeIfEmpty(join(standaloneDir, 'projects'));
  await removeIfEmpty(standaloneDir);
}

export async function migrateStandaloneChatToCowork(): Promise<void> {
  setAwaitedCoworkTabs({
    workspaceIds: new Set([COWORK_DEFAULT_WORKSPACE_ID]),
    complete: false,
  });
  await loadCoworkMigrationMapCache();

  if (await hasMigrationRun(COWORK_WORKSPACES_MIGRATION_KEY)) {
    setAwaitedCoworkTabs();
    return;
  }

  const idMap: Record<string, string> = {
    ...(await readCoworkMigrationMap()).idMap,
  };

  let unfinished = false;
  const awaited = new Map<string, string>();
  let complete = true;

  if ((await lstatIfPresent(getStandaloneChatDir())) !== null) {
    const listed = await listOrderedLegacyProjectIds();
    const { legacyIds, fallbackNameById } = listed;
    ({ complete } = listed);
    if (!complete) {
      unfinished = true;
      logMainProcessWarn('[cowork-migration] Legacy projects not listed');
    }
    for (const legacyId of legacyIds) {
      try {
        const moved = new Map(Object.entries(idMap)).get(legacyId);
        if (moved !== undefined) {
          const left = await retryWaitingArchives(legacyId, moved);
          if (left > 0) reportWaiting(legacyId, left);
          unfinished ||= left > 0;
          await removeEmptyProjectFolder(legacyId);
          continue;
        }
        if (await mayBringChats(legacyId))
          awaited.set(legacyId, candidateWorkspaceId(legacyId));
        const { workspaceId, waiting, left } = await migrateOneProject(
          legacyId,
          fallbackNameById.get(legacyId),
          awaited,
        );
        if (waiting > 0) reportWaiting(legacyId, waiting);
        unfinished ||= waiting > 0;
        idMap[legacyId] = workspaceId;
        await writeCoworkMigrationMap(idMap);
        await removeEmptyProjectFolder(legacyId);
        if (left > 0)
          logMainProcessWarn('[cowork-migration] Old files stay', {
            legacyId,
            entries: left,
          });
      } catch (error) {
        unfinished = true;
        if (error instanceof LegacyTabsRefusedError) awaited.delete(legacyId);
        logMainProcessWarn('[cowork-migration] A legacy project waits', {
          legacyId,
          ...(error instanceof LegacyProjectRefusedError && {
            reason: error.message,
          }),
        });
      }
    }
  }
  setAwaitedCoworkTabs({ workspaceIds: new Set(awaited.values()), complete });

  if (!unfinished) await finalizeStandaloneChatTree();
  await writeCoworkMigrationMap(idMap);
  if (!unfinished) {
    await markMigrationRun(COWORK_WORKSPACES_MIGRATION_KEY);
  }
}
