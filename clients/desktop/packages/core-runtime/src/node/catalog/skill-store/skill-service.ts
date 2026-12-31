import {
  applySkillInstallOriginCopy,
  assertStoredSkillContext,
  isSkillOriginPlan,
  planSkillInstallOriginCopy,
  readSharedSkill,
  recordSharedSkillRead,
  type SharedSkillSource,
  type PublicCollectionMembers,
  type PublicSkillSource,
  type SkillSharedItemInstallRecord,
  type SkillInstallFailureSource,
  type SkillStorePeerPorts,
  skillStorePeer,
  skillOriginBinding,
  skillOriginSnapshot,
  type SkillOriginPlan,
  undoSkillInstallOriginCopy,
  getSharedSkillInstallIds,
  hasSkillInstallReceipt,
  recordSkillRemoval,
  type SkillRemovalBinding,
  skillResourceContextEnabled,
  skillContextSnapshot,
  assertSkillContextSnapshot,
  recordSharedItemInstall,
  recordSharedItemLocalUninstallDurably,
  BRAND,
  reportInstallFailure,
  isInstalledSkillSourceId,
  writeFileAtomically,
  syncDirectory,
  syncTreeDurably,
  writeFileAtomicallySync,
  logMainProcessWarn,
  getCustomSkillNameValidationError,
  getSkillFilePathValidationError,
  parseGitHubSource,
  discoverSkillsFromGitHub,
  getGitHubToken,
  fetchGitHubTree,
  fetchRiskAssessment,
  getBundledSkillsDir,
  getBundledSkillDir,
  parseFrontmatter,
  parseFrontmatterAndBody,
  safeReadText,
  prepareSkillUninstall,
  getPublicCollectionShareSnapshot,
  getPublicSkillShareSnapshot,
} from './host';
import type { AppError } from '@canopy/protocol/app-errors';
import { isInstallReceipt } from '@canopy/protocol/install-receipt';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { TextDecoder } from 'node:util';
import * as yaml from 'js-yaml';
import { normalizeInstalledAt } from '@canopy/protocol/installed-items';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  isPipelinePackageDigest,
  isSafeCapabilityPackagePath,
} from '@canopy/protocol/pipelines';
import type {
  IPCResult,
  IPCResultWithAppError,
} from '@canopy/pipeline-interop/stored-pipelines';
import type {
  InstalledSkillInfo,
  FetchAvailableSkillsResponse,
  SkillContentResponse,
  SkillUpdateProgress,
} from '@canopy/protocol/skills';
import type {
  PublicShareSkillOrigin,
  SaveCustomSkillRequest,
  SkillEditableFile,
  SkillFileContentResponse,
  SkillFilesResponse,
  SourceMetadata,
  WriteRawSkillRequest,
  WriteRawSkillResult,
  SkillWriteFailureCode,
  SkillLockEntry,
} from './types';
import {
  notifySkillStoreChanged,
  ownsSkillStoreMaintenance,
  runSkillMutation,
  skillMutationPending,
} from './skill-mutations';
import { CloudCopyConsentStore } from './cloud-copy-consents';
import {
  SKILL_REPLACEMENT_JOURNAL,
  hasPendingSkillReplacement,
} from './skill-replacement-state';
import { damagedCopyPath } from '../../damaged-copies';
import { isStorageOutcomeUnknownError } from '../../../storage';
import { isErrnoException, isRecord } from '../../type-guards';
import { normalizeGitHubRepoRef } from '@canopy/protocol/plugins';
import {
  installSkill,
  resolveDiscoveredSkill,
  sanitizeName,
} from './installer';
import {
  readLockFile,
  readLockFileStatus,
  readCommittedLockStatus,
  readSettledLockStatusSync,
  skillLockMigrationSettled,
  lockEntriesOf,
  type SkillLockRead,
  assertLockWritable,
  addLockEntry,
  removeLockEntry,
  fetchSkillFolderHash,
  checkForUpdate,
  getLockKey,
  parseLockKey,
} from './lock-file';
import {
  getSkillDir,
  getSkillsRootDir,
  getSourceDir,
  getSourceMetadataPath,
  deriveSourceId,
  BUILTIN_SOURCE_ID,
  CUSTOM_SOURCE_ID,
  isBuiltinSourceId,
  isCustomSourceId,
} from './paths';
import { isPathInside } from '../../path-safety';
import {
  parseShareRemoteMetadata,
  type ShareRemoteMetadata,
} from '@canopy/protocol/sharing';
import {
  logSkillLinkMove,
  skillLinkCursor,
  walkSkillLinkMoves,
  type SkillLinkCursor,
} from './skill-link-log';

type SkillUpdateProgressReporter = (progress: SkillUpdateProgress) => void;

const SKILL_SHARE_LINKS_FILE = '.share-links.json';
/**
 * Remotes a share delete removed while a swap's intent couldn't be read, so
 * no recovery restores their links. Emptied by a recovery that settles every
 * swap; until then it grows by one remote per such delete.
 */
const DELETED_SHARE_REMOTES_FILE = '.deleted-share-remotes.json';

function getSkillShareLinksPath(): string {
  return path.join(getSkillsRootDir(), SKILL_SHARE_LINKS_FILE);
}

interface SkillShareLinksRead {
  links: Record<string, ShareRemoteMetadata>;
  /**
   * The bytes read when the file exists but can't be parsed, so its links are
   * unknown; they are what a write first copies aside.
   */
  damagedBytes?: Buffer;
}

const getDeletedShareRemotesPath = (): string =>
  path.join(getSkillsRootDir(), DELETED_SHARE_REMOTES_FILE);

/**
 * The listed remotes; an empty set when there is no list, and null when it
 * can't be read or parsed (not a regular file, a link, or not a list of ids).
 * Opened without following a link or blocking on a special file.
 */
async function readDeletedRemotes(): Promise<Set<string> | null> {
  const file = await fsp
    .open(
      getDeletedShareRemotesPath(),
      fs.constants.O_RDONLY |
        (fs.constants.O_NOFOLLOW ?? 0) |
        (fs.constants.O_NONBLOCK ?? 0),
    )
    .catch((error: unknown) =>
      hasFileSystemErrorCode(error, 'ENOENT') ? undefined : null,
    );
  if (file === undefined) return new Set();
  if (file === null) return null;
  try {
    if (!(await file.stat()).isFile()) return null;
    const value: unknown = JSON.parse(await file.readFile('utf8'));
    return Array.isArray(value) &&
      value.every((id): id is string => typeof id === 'string')
      ? new Set(value)
      : null;
  } catch {
    return null;
  } finally {
    await file.close();
  }
}

/**
 * Lists a deleted remote, durably and owner-only, under the skill lock. A
 * list that can't be read is left as found: recovery already restores no
 * link while it stands.
 */
async function recordDeletedRemote(
  remoteId: string,
  abort?: SkillUpdateAbort,
): Promise<void> {
  const listed = await readDeletedRemotes();
  if (listed === null || listed.has(remoteId)) return;
  abort?.beforeCommit?.();
  await writeFileAtomically(
    getDeletedShareRemotesPath(),
    JSON.stringify([...listed, remoteId]),
    { durable: true, mode: 0o600 },
  );
}

/** A missing store has no links; a file that can't be read at all throws. */
function readSkillShareLinksFile(): SkillShareLinksRead {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(getSkillShareLinksPath());
  } catch (error) {
    if (hasFileSystemErrorCode(error, 'ENOENT')) return { links: {} };
    throw error;
  }
  const damaged = { links: {}, damagedBytes: bytes };
  // Decoding would turn a bad byte into U+FFFD and a rewrite would lose it.
  if (!isUtf8(bytes)) return damaged;
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return damaged;
    }
    const links: Record<string, ShareRemoteMetadata> = {};
    for (const [localId, value] of Object.entries(parsed)) {
      const remote = parseShareRemoteMetadata(value);
      if (!remote) return damaged;
      links[localId] = remote;
    }
    return { links };
  } catch {
    return damaged;
  }
}

/** A damaged store reads as no links, so listing shows no share state. */
function readSkillShareLinks(): Record<string, ShareRemoteMetadata> {
  return readSkillShareLinksFile().links;
}

/**
 * Durable and atomic. The bytes of a damaged store, as read when it was judged
 * damaged, are first copied aside durably under an unused name; a lost link
 * to a private copy is found again by an identical republish.
 */
function writeSkillShareLinks(
  links: Record<string, ShareRemoteMetadata>,
  damagedBytes?: Buffer,
): void {
  const filePath = getSkillShareLinksPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (damagedBytes)
    writeFileAtomicallySync(damagedCopyPath(filePath), damagedBytes, {
      durable: true,
    });
  try {
    writeFileAtomicallySync(filePath, `${JSON.stringify(links, null, 2)}\n`, {
      encoding: 'utf8',
      durable: true,
    });
  } catch (error) {
    if (!isStorageOutcomeUnknownError(error)) throw error;
    logMainProcessWarn(
      '[skills] Share links installed, but their folder flush failed',
      error,
    );
  }
}

function writeSkillRemoteMetadataUnlocked(
  localId: string,
  remote: ShareRemoteMetadata,
  beforeCommit?: () => void,
): void {
  const { links, damagedBytes } = readSkillShareLinksFile();
  links[localId] = { ...remote };
  beforeCommit?.();
  writeSkillShareLinks(links, damagedBytes);
}

async function skillFolderExists(localId: string): Promise<boolean> {
  const slash = localId.lastIndexOf('/');
  if (slash < 0) return false;
  const sourceId = localId.slice(0, slash);
  // A built-in skill lives in the app bundle and is never renamed or removed.
  if (isBuiltinSourceId(sourceId)) return true;
  const skillDir = validateSkillPath(sourceId, localId.slice(slash + 1));
  if (skillDir === null) return false;
  return fsp.stat(skillDir).then(
    () => true,
    (error: unknown) => {
      // Only a missing folder is absent; any other error fails the write, so
      // its caller can try again.
      if (
        hasFileSystemErrorCode(error, 'ENOENT') ||
        hasFileSystemErrorCode(error, 'ENOTDIR')
      )
        return false;
      throw error;
    },
  );
}

/**
 * Whether a write that followed a rename must not land: a skill now at a
 * name it left may be the one the caller read, and the new name's link to
 * another cloud copy, or a newer one to this copy, came from its own share.
 */
async function followedLinkWriteRefused(
  path: string[],
  remote: ShareRemoteMetadata,
): Promise<boolean> {
  const current = path[path.length - 1];
  if (current === undefined || path.length === 1) return false;
  for (const name of path)
    if (name !== current && (await skillFolderExists(name))) return true;
  return (
    readSkillShareLinks()[current] !== undefined &&
    replacesOtherLink(current, remote)
  );
}

/** A link of another account or cloud copy, or a newer one, isn't replaced. */
function replacesOtherLink(
  current: string,
  remote: ShareRemoteMetadata,
): boolean {
  const existing = readSkillShareLinks()[current];
  return (
    existing === undefined ||
    existing.accountId !== remote.accountId ||
    existing.remoteId !== remote.remoteId ||
    existing.sharedAt > remote.sharedAt
  );
}

/**
 * Under the skill lock, so a rename moves a link no writer touches meanwhile.
 * `since` is the generation captured before the caller first read the skill
 * by name; the link follows the renames logged after it. A skill uninstalled
 * since, or a name the log can't vouch for, gets no new link. With
 * `replaceOnly`, it only refreshes the same copy's link, so a link cleared
 * or replaced meanwhile stands.
 */
export function writeSkillRemoteMetadata(
  localId: string,
  remote: ShareRemoteMetadata,
  since: number | SkillLinkCursor = skillLinkCursor(),
  options: { replaceOnly?: boolean } & SkillUpdateAbort = {},
): Promise<void> {
  return runSkillMutation(async () => {
    options.signal?.throwIfAborted();
    const walk = walkSkillLinkMoves(localId, since);
    const current = walk.path[walk.path.length - 1] ?? localId;
    if (
      walk.live &&
      (await skillFolderExists(current)) &&
      !(await followedLinkWriteRefused(walk.path, remote)) &&
      !(options.replaceOnly === true && replacesOtherLink(current, remote))
    ) {
      writeSkillRemoteMetadataUnlocked(current, remote, options.beforeCommit);
    } else if (!replacesOtherLink(current, remote)) {
      // The cloud has this copy's newer hash, and its link stayed at that
      // name (kept by an uninstall, or moved by a rename): it gets the hash,
      // so the next update isn't refused. No link is ever created here.
      writeSkillRemoteMetadataUnlocked(current, remote, options.beforeCommit);
    } else {
      options.signal?.throwIfAborted();
      logMainProcessWarn(
        "[skills] A share link wasn't saved: its skill was renamed, replaced or removed while it was shared",
      );
      // CAN-9911: a new link that cannot land is refused, so the share flow
      // never reports a link (or writes consent) for the wrong skill. A
      // refresh of an existing link keeps standing aside silently.
      if (options.replaceOnly !== true) throw new SkillLinkNotSavedError();
    }
  });
}

/** A share link write that could not land on the skill its caller read. */
export class SkillLinkNotSavedError extends Error {
  constructor() {
    super(
      'The skill was renamed, replaced or removed while it was shared, so its link was not saved.',
    );
    this.name = 'SkillLinkNotSavedError';
  }
}

export function clearSkillRemoteMetadataByRemoteId(
  remoteId: string,
  abort?: SkillUpdateAbort,
): Promise<number> {
  return runSkillMutation(async () => {
    abort?.signal?.throwIfAborted();
    // An interrupted rename may hold this share's link only in its intent.
    // Take it out first, or list the remote (an intent can't be read, or
    // moved this link), so no recovery, this one or one after an exit here,
    // restores the link.
    if (!(await forgetRemoteInIntents(remoteId, abort)))
      await recordDeletedRemote(remoteId, abort);
    await listRemoteForUninstalls(remoteId, abort);
    // Then settle the rename, so the delete sees where its link is now.
    await recoverInterruptedCustomSaves(abort);
    abort?.signal?.throwIfAborted();
    const links = readSkillShareLinks();
    let count = 0;
    for (const [localId, remote] of Object.entries(links)) {
      if (remote.remoteId !== remoteId) continue;
      delete links[localId];
      count += 1;
    }
    if (count > 0) {
      abort?.beforeCommit?.();
      writeSkillShareLinks(links);
    }
    // Only now: until the stored links are gone, an uninstall record still
    // holds the link, so finishing it drops a stored one by value.
    await forgetRemoteInUninstalls(remoteId, abort);
    return count;
  });
}

/** A rename's link move: the link, and what the new name held before. */
interface SkillLinkMove {
  remote: ShareRemoteMetadata;
  previousDestination: ShareRemoteMetadata | null;
}

/**
 * What a rename's commit finds as planned, or refuses: both names' links and
 * the old name's receipt binding, compared by value, absent ones included.
 * App writers wait for the skill lock the save holds (CAN-8020), so only an
 * outside edit changes them.
 */
interface SkillRenamePlan {
  links: Record<string, ShareRemoteMetadata | null>;
  origin: string;
}

function moveSkillRemoteMetadata(
  sourceLocalId: string,
  destinationLocalId: string,
  remote: ShareRemoteMetadata,
): void {
  const links = readSkillShareLinks();
  links[destinationLocalId] = remote;
  delete links[sourceLocalId];
  writeSkillShareLinks(links);
}

/**
 * Safe to repeat: a link no longer at the new name is left alone. With
 * `restoreSource` false the link only leaves the new name.
 */
function undoSkillRemoteMove(
  sourceLocalId: string,
  destinationLocalId: string,
  { remote, previousDestination }: SkillLinkMove,
  restoreSource = true,
  restoreDestination = true,
  deleted: (remoteId: string) => boolean = () => false,
  beforeCommit?: () => void,
): void {
  const { links, damagedBytes } = readSkillShareLinksFile();
  const current = links[destinationLocalId];
  // A link cleared meanwhile stays cleared. Where a share delete cleared it,
  // the new name's earlier link still goes back.
  if (
    current?.remoteId !== remote.remoteId &&
    !(current === undefined && deleted(remote.remoteId))
  )
    return;
  // A share update written to the source meanwhile is newer: keep it. One
  // the new name got since (keep-in-step's hash) goes back with the link.
  if (restoreSource && current && !deleted(current.remoteId))
    links[sourceLocalId] ??= current;
  if (
    previousDestination &&
    restoreDestination &&
    !deleted(previousDestination.remoteId)
  ) {
    links[destinationLocalId] = previousDestination;
  } else {
    delete links[destinationLocalId];
  }
  beforeCommit?.();
  writeSkillShareLinks(links, damagedBytes);
}

/**
 * Check that a value is a safe, single-level directory name with no traversal.
 */
function isSafeSegment(value: string): boolean {
  return (
    !!value &&
    value !== '.' &&
    value !== '..' &&
    !path.isAbsolute(value) &&
    !value.includes('/') &&
    !value.includes('\\') &&
    value === path.basename(value)
  );
}

/**
 * Validate that a resolved skill path stays inside the skills root directory.
 * Returns the resolved path or null if traversal is detected.
 */
function validateSkillPath(sourceId: string, skillName: string): string | null {
  if (!isSafeSegment(sourceId) || !isSafeSegment(skillName)) return null;
  // A save's or uninstall's staging folder is never a skill's name.
  if (skillName.toLowerCase().startsWith('.canopy-skill-')) return null;
  const root = path.resolve(getSkillsRootDir());
  const skillDir = path.resolve(getSkillDir(sourceId, skillName));
  if (!isPathInside(root, skillDir) || skillDir === root) return null;
  return skillDir;
}

/** Narrow an unknown thrown value to a Node errno with the given code. */
function hasFileSystemErrorCode(error: unknown, code: string): boolean {
  // Realm-safe on purpose: a native filesystem error raised under a test
  // runner is not an `instanceof Error` of the caller's realm.
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

/**
 * Validate every existing path component below a canonical trusted root before
 * mutating it. Missing suffixes are safe to create after their nearest
 * existing ancestor has passed containment and symlink checks.
 */
async function isSafeMutationPath(
  trustedRoot: string,
  targetPath: string,
): Promise<boolean> {
  const root = path.resolve(trustedRoot);
  const target = path.resolve(targetPath);
  if (target === root || !isPathInside(root, target)) return false;

  let canonicalRoot: string;
  try {
    canonicalRoot = await fsp.realpath(root);
  } catch (error) {
    return hasFileSystemErrorCode(error, 'ENOENT');
  }

  let current = root;
  const relative = path.relative(root, target);
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      const stats = await fsp.lstat(current);
      if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
      const canonicalCurrent = await fsp.realpath(current);
      if (
        canonicalCurrent !== canonicalRoot &&
        !isPathInside(canonicalRoot, canonicalCurrent)
      ) {
        return false;
      }
    } catch (error) {
      if (hasFileSystemErrorCode(error, 'ENOENT')) return true;
      throw error;
    }
  }

  return true;
}

/**
 * Resolve the on-disk directory a skill's files live in for read-only access.
 * Built-in skills resolve into the bundled resources tree; everything else
 * resolves through {@link validateSkillPath}.
 */
function resolveSkillDirForRead(
  sourceId: string,
  skillName: string,
): string | null {
  if (isBuiltinSourceId(sourceId)) {
    if (!isSafeSegment(skillName)) return null;
    const root = path.resolve(getBundledSkillsDir());
    const skillDir = path.resolve(getBundledSkillDir(skillName));
    return isPathInside(root, skillDir) && skillDir !== root ? skillDir : null;
  }
  return validateSkillPath(sourceId, skillName);
}

type ResolvedSkillDir =
  | { status: 'ok'; path: string }
  | { status: 'invalid' }
  | { status: 'missing' };

/**
 * Canonically anchor a skill directory to its trusted storage root. Every
 * path component below that root must be a real directory entry rather than
 * a symlink, preventing source- or skill-level links from escaping storage.
 */
async function resolveCanonicalSkillDirForRead(
  sourceId: string,
  skillName: string,
): Promise<ResolvedSkillDir> {
  const skillDir = resolveSkillDirForRead(sourceId, skillName);
  if (!skillDir) return { status: 'invalid' };

  const trustedRoot = path.resolve(
    isBuiltinSourceId(sourceId) ? getBundledSkillsDir() : getSkillsRootDir(),
  );
  const relative = path.relative(trustedRoot, skillDir);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return { status: 'invalid' };
  }

  try {
    let current = trustedRoot;
    for (const segment of relative.split(path.sep)) {
      current = path.join(current, segment);
      const stats = await fsp.lstat(current);
      if (stats.isSymbolicLink()) return { status: 'invalid' };
    }

    const [canonicalRoot, canonicalSkillDir] = await Promise.all([
      fsp.realpath(trustedRoot),
      fsp.realpath(skillDir),
    ]);
    if (
      canonicalSkillDir === canonicalRoot ||
      !isPathInside(canonicalRoot, canonicalSkillDir)
    ) {
      return { status: 'invalid' };
    }
    const stats = await fsp.stat(canonicalSkillDir);
    return stats.isDirectory()
      ? { status: 'ok', path: canonicalSkillDir }
      : { status: 'missing' };
  } catch (error) {
    if (hasFileSystemErrorCode(error, 'ENOENT')) {
      return { status: 'missing' };
    }
    throw error;
  }
}

/**
 * Resolve a skill-relative file path. Deliberately more
 * permissive than the authoring-side validation (installed GitHub skills may
 * contain names custom authoring rejects) but still traversal-safe. Only
 * local reads accept literal POSIX backslashes; mutation callers retain the
 * restricted policy, and portable bundle validation remains separate.
 */
function resolveSkillFilePath(
  skillDir: string,
  filePath: string,
  pathPolicy: 'restricted' | 'local-read' = 'restricted',
): string | null {
  if (
    !filePath ||
    (filePath.includes('\\') &&
      (pathPolicy !== 'local-read' || path.sep === '\\')) ||
    path.isAbsolute(filePath)
  ) {
    return null;
  }
  const segments = filePath.split('/');
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === '.' ||
        segment === '..' ||
        segment.startsWith('.'),
    )
  ) {
    return null;
  }
  const root = path.resolve(skillDir);
  const resolved = path.resolve(root, ...segments);
  if (!isPathInside(root, resolved)) return null;
  return resolved;
}

/**
 * Recursively collect file paths (POSIX-relative to `dir`). Dot-entries are
 * skipped so `.git` and editor metadata never surface in the UI.
 */
async function collectSkillFiles(dir: string, base = ''): Promise<string[]> {
  const out: string[] = [];
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await collectSkillFiles(path.join(dir, entry.name), rel)));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * Collect a bounded file preview without blocking Electron's main event loop.
 * The visit budget also bounds deeply nested trees that contain few files.
 */
async function collectSkillFilesBounded(
  dir: string,
  maxFiles: number,
  maxEntries: number,
): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  const pending: Array<{ absolute: string; relative: string }> = [
    { absolute: dir, relative: '' },
  ];
  let entriesVisited = 0;

  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) break;
    const directory = await fsp.opendir(current.absolute);
    try {
      while (true) {
        const entry = await directory.read();
        if (!entry) break;
        if (entriesVisited >= maxEntries) {
          return {
            files: files.sort((a, b) => a.localeCompare(b)),
            truncated: true,
          };
        }
        entriesVisited += 1;
        if (entry.name.startsWith('.')) continue;

        const relative = current.relative
          ? `${current.relative}/${entry.name}`
          : entry.name;
        if (entry.isDirectory()) {
          pending.push({
            absolute: path.join(current.absolute, entry.name),
            relative,
          });
        } else if (entry.isFile() && relative !== 'SKILL.md') {
          files.push(relative);
          if (files.length >= maxFiles) {
            const hasUnvisitedEntry = (await directory.read()) !== null;
            return {
              files: files.sort((a, b) => a.localeCompare(b)),
              truncated: hasUnvisitedEntry || pending.length > 0,
            };
          }
        }
      }
    } finally {
      await directory.close();
    }
  }

  return {
    files: files.sort((a, b) => a.localeCompare(b)),
    truncated: false,
  };
}

/**
 * Remove every supporting entry that is not part of the editor's desired
 * file set. Unlike the UI preview walker, exact-sync cleanup includes hidden
 * entries and removes symlinks without following them.
 */
async function removeObsoleteSkillEntries(
  dir: string,
  keep: ReadonlySet<string>,
  base = '',
): Promise<void> {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const relative = base ? `${base}/${entry.name}` : entry.name;
    if (relative === 'SKILL.md') continue;
    const normalizedRelative = relative.toLowerCase();

    const absolute = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      await fsp.rm(absolute, { force: true });
      continue;
    }
    if (entry.isDirectory()) {
      let keptDescendant = false;
      keep.forEach((candidate) => {
        if (candidate.startsWith(`${normalizedRelative}/`)) {
          keptDescendant = true;
        }
      });
      if (!keptDescendant) {
        await fsp.rm(absolute, { recursive: true, force: true });
        continue;
      }
      await removeObsoleteSkillEntries(absolute, keep, relative);
      try {
        await fsp.rmdir(absolute);
      } catch (error) {
        if (!hasFileSystemErrorCode(error, 'ENOTEMPTY')) throw error;
      }
      continue;
    }
    if (!keep.has(normalizedRelative)) {
      await fsp.rm(absolute, { force: true });
    }
  }
}

type ResolvedSkillFile =
  | { status: 'ok'; path: string }
  | { status: 'invalid' }
  | { status: 'missing' };

/**
 * Resolve a file through the canonical skill root and reject every symlinked
 * path segment before opening it.
 */
async function resolveSkillFileForRead(
  skillDir: string,
  filePath: string,
): Promise<ResolvedSkillFile> {
  if (!resolveSkillFilePath(skillDir, filePath, 'local-read')) {
    return { status: 'invalid' };
  }

  let root: string;
  try {
    root = await fsp.realpath(skillDir);
  } catch (error) {
    if (hasFileSystemErrorCode(error, 'ENOENT')) {
      return { status: 'missing' };
    }
    throw error;
  }

  let current = root;
  const segments = filePath.split('/');
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment) return { status: 'invalid' };
    current = path.join(current, segment);
    let stats;
    try {
      stats = await fsp.lstat(current);
    } catch (error) {
      if (hasFileSystemErrorCode(error, 'ENOENT')) {
        return { status: 'missing' };
      }
      throw error;
    }
    if (stats.isSymbolicLink()) {
      return { status: 'invalid' };
    }
    if (index < segments.length - 1 && !stats.isDirectory()) {
      return { status: 'missing' };
    }
  }

  const canonical = await fsp.realpath(current);
  if (!isPathInside(root, canonical)) {
    return { status: 'invalid' };
  }
  const stats = await fsp.stat(canonical);
  return stats.isFile()
    ? { status: 'ok', path: canonical }
    : { status: 'missing' };
}

function getSkillUpdateStatusPath(): string {
  return path.join(getSkillsRootDir(), 'update-status.json');
}

function readSkillUpdateStatus(): Record<string, boolean> {
  try {
    const filePath = getSkillUpdateStatusPath();
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return {};
    const entries = Object.entries(parsed).filter(
      (entry): entry is [string, boolean] => typeof entry[1] === 'boolean',
    );
    const status = Object.create(null) as Record<string, boolean>;
    for (const [key, value] of entries) {
      status[key] = value;
    }
    return status;
  } catch {
    return {};
  }
}

function writeSkillUpdateStatus(status: Record<string, boolean>): void {
  const filePath = getSkillUpdateStatusPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(status, null, 2) + '\n', 'utf-8');
}

function setSkillUpdateStatus(
  sourceId: string,
  skillName: string,
  updateAvailable: boolean,
): void {
  const key = getLockKey(sourceId, skillName);
  const status = readSkillUpdateStatus();
  status[key] = updateAvailable;
  writeSkillUpdateStatus(status);
}

function removeSkillUpdateStatus(sourceId: string, skillName: string): void {
  const key = getLockKey(sourceId, skillName);
  const status = readSkillUpdateStatus();
  if (!(key in status)) return;
  delete status[key];
  writeSkillUpdateStatus(status);
}

function writeSourceMetadata(sourceId: string, metadata: SourceMetadata): void {
  const dir = getSourceDir(sourceId);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = getSourceMetadataPath(sourceId);
  // Atomic, so an exit never leaves a torn file; it has no durable reader.
  writeFileAtomicallySync(filePath, JSON.stringify(metadata, null, 2), {
    encoding: 'utf8',
  });
}

function readSkillDescription(sourceId: string, skillName: string): string {
  const skillMdPath = path.join(getSkillDir(sourceId, skillName), 'SKILL.md');
  const content = safeReadText(skillMdPath);
  if (!content) return '';
  const fm = parseFrontmatter<{ description?: string }>(content);
  return fm?.description || '';
}

function deriveShareableSource(entry: {
  sourceType: string;
  sourceUrl: string;
}): InstalledSkillInfo['shareableSource'] {
  if (entry.sourceType !== 'github') {
    return undefined;
  }

  const parsed = parseGitHubSource(entry.sourceUrl);
  if (!parsed) {
    return undefined;
  }

  try {
    return {
      type: 'github',
      repo: normalizeGitHubRepoRef(`${parsed.owner}/${parsed.repo}`),
    };
  } catch {
    return undefined;
  }
}

function loadBuiltinSkills(): InstalledSkillInfo[] {
  const dir = getBundledSkillsDir();
  if (!fs.existsSync(dir)) return [];

  const results: InstalledSkillInfo[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillMdPath = path.join(dir, entry.name, 'SKILL.md');
    if (!fs.existsSync(skillMdPath)) continue;

    const content = safeReadText(skillMdPath);
    const description = content
      ? parseFrontmatter<{ description?: string }>(content)?.description || ''
      : '';

    results.push({
      name: entry.name,
      sourceId: BUILTIN_SOURCE_ID,
      description,
      source: `${BRAND.displayName} (built-in)`,
      installedAt: '',
      updatedAt: '',
      updateAvailable: false,
      builtIn: true,
      shareableSource: { type: 'builtin', id: 'app' },
    });
  }

  return results;
}

function loadCustomSkills(): InstalledSkillInfo[] {
  const dir = getSourceDir(CUSTOM_SOURCE_ID);
  if (!fs.existsSync(dir)) return [];

  const results: InstalledSkillInfo[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (
      entry.name.startsWith(CUSTOM_SWAP_PREFIX) ||
      entry.name.startsWith(CUSTOM_STAGE_PREFIX) ||
      entry.name.startsWith(CUSTOM_TRASH_PREFIX)
    ) {
      // CAN-9911: only the store's owner recovers; a reader lists as found.
      if (ownsSkillStoreMaintenance()) queueCustomSaveRecovery();
      continue;
    }
    if (entry.name.startsWith('.')) continue;
    if (!entry.isDirectory()) continue;
    const skillMdPath = path.join(dir, entry.name, 'SKILL.md');
    if (!fs.existsSync(skillMdPath)) continue;

    const content = safeReadText(skillMdPath);
    const description = content
      ? parseFrontmatter<{ description?: string }>(content)?.description || ''
      : '';
    let stat: fs.Stats;
    try {
      stat = fs.statSync(skillMdPath);
    } catch (error) {
      // Windows atomic-save race: a refresh can stat SKILL.md while it is
      // delete-pending (EPERM), held (EBUSY) or mid-swap (ENOENT). Skip the
      // row; the next refresh lists it.
      if (
        hasFileSystemErrorCode(error, 'ENOENT') ||
        hasFileSystemErrorCode(error, 'EPERM') ||
        hasFileSystemErrorCode(error, 'EBUSY')
      ) {
        continue;
      }
      throw error;
    }
    const updatedAt = stat.mtime.toISOString();

    results.push({
      name: entry.name,
      sourceId: CUSTOM_SOURCE_ID,
      description,
      source: `${BRAND.displayName} (custom)`,
      // CAN-5239: empty means unknown. How the detail header labels an
      // unknown date (its "Installed" fallback) belongs to the later
      // ordering and UI change.
      installedAt: '',
      updatedAt,
      updateAvailable: false,
      custom: true,
    });
  }

  return results;
}

export function loadSkills(): IPCResult<InstalledSkillInfo[]> {
  try {
    let rootNames: string[] | null;
    try {
      rootNames = fs.readdirSync(getSkillsRootDir());
    } catch (error) {
      rootNames = hasFileSystemErrorCode(error, 'ENOENT') ? [] : null;
    }
    // A root that can't be listed still lists every skill; recovery retries
    // it, and the write gates stay closed meanwhile.
    if (
      ownsSkillStoreMaintenance() &&
      (rootNames === null || rootNames.some(isUninstallIntentName))
    )
      queueUninstallRecovery();
    const lock = readLockFile();
    const updateStatus = readSkillUpdateStatus();
    const skills: InstalledSkillInfo[] = [];
    const shareLinks = readSkillShareLinks();

    for (const [key, entry] of Object.entries(lock.skills)) {
      const { sourceId, skillName } = parseLockKey(key);
      const skillDir = getSkillDir(sourceId, skillName);
      if (!fs.existsSync(skillDir)) continue;
      const shareableSource = deriveShareableSource(entry);

      skills.push({
        name: skillName,
        sourceId,
        description: readSkillDescription(sourceId, skillName),
        source: entry.source,
        installedAt: normalizeInstalledAt(entry.installedAt) ?? '',
        updatedAt: entry.updatedAt,
        updateAvailable: updateStatus[key] ?? false,
        ...(shareableSource ? { shareableSource } : {}),
        ...(shareLinks[`${sourceId}/${skillName}`]
          ? { remote: shareLinks[`${sourceId}/${skillName}`] }
          : {}),
      });
    }

    // Merge built-in skills from bundled resources
    skills.push(
      ...loadBuiltinSkills().map((skill) => ({
        ...skill,
        ...(shareLinks[`${skill.sourceId}/${skill.name}`]
          ? { remote: shareLinks[`${skill.sourceId}/${skill.name}`] }
          : {}),
      })),
    );

    // Merge user-authored custom skills
    skills.push(
      ...loadCustomSkills().map((skill) => ({
        ...skill,
        ...(shareLinks[`${skill.sourceId}/${skill.name}`]
          ? { remote: shareLinks[`${skill.sourceId}/${skill.name}`] }
          : {}),
      })),
    );

    skills.sort((a, b) => a.name.localeCompare(b.name));
    return { success: true, data: skills };
  } catch (error) {
    return { success: false, error: String(error) };
  }
}

export async function fetchAvailable(
  source: string,
): Promise<IPCResult<FetchAvailableSkillsResponse>> {
  try {
    const parsed = parseGitHubSource(source);
    if (!parsed) {
      return {
        success: false,
        error:
          'Invalid source. Use owner/repo or a GitHub URL (e.g. https://github.com/owner/repo).',
      };
    }

    const { owner, repo, branch, subPath } = parsed;
    const normalizedSource = `${owner}/${repo}`;

    const discoveryResult = await discoverSkillsFromGitHub(
      owner,
      repo,
      branch,
      subPath,
    );

    const { skills, hasMarketplace } = discoveryResult;

    // Fetch risk for the discovered skills
    const skillNames = skills.map((s) => s.name);
    const riskData =
      skillNames.length > 0
        ? await fetchRiskAssessment(normalizedSource, skillNames)
        : {};

    // Filter out already installed skills from this source; never treat an
    // unreadable, uncommitted, or refused lock as empty and re-offer skills.
    const lockRead = await readCommittedLockStatus();
    const lockErr = unreadableLockError(lockRead);
    if (lockErr) return { success: false, error: lockErr };
    const lock = lockEntriesOf(lockRead);
    const sourceId = deriveSourceId('github', normalizedSource);
    // An entry whose folder is gone is offered again, so a reinstall repairs it.
    const installedForSource = new Set(
      Object.entries(lock.skills)
        .filter(([, entry]) => entry.sourceId === sourceId)
        .map(([key]) => parseLockKey(key).skillName)
        .filter((name) => fs.existsSync(getSkillDir(sourceId, name))),
    );
    const availableSkills = skills.filter(
      (s) => !installedForSource.has(sanitizeName(s.name)),
    );

    return {
      success: true,
      data: {
        source: normalizedSource,
        skills: availableSkills,
        riskInfo: riskData,
        hasMarketplace,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: message };
  }
}

export async function installSkills(
  source: string,
  skillNames: string[],
  abort?: SkillUpdateAbort,
): Promise<IPCResultWithAppError<void>> {
  const result = await installSkillsReporting(source, skillNames, abort);
  return { ...result, data: undefined };
}

/** What happened to one requested skill name (CAN-9774). */
export interface SkillInstallOutcome {
  readonly name: string;
  readonly outcome:
    | 'installed'
    | 'kept'
    | 'occupied'
    | 'not_found'
    | 'ambiguous';
}

/**
 * Installs skills from one GitHub source and reports each requested name.
 * Rule N1: a name resolves to exactly one discovery entry or is reported.
 * Rule K1/K2: with `keepExisting`, a skill whose folder is already taken is
 * `kept` and gets no lock entry (`occupied` when the folder there has none).
 * The first error stops the batch, as before;
 * a failure still carries the outcomes of the names finished before it.
 */
export async function installSkillsReporting(
  source: string,
  skillNames: readonly string[],
  options: { readonly keepExisting?: boolean } & SkillUpdateAbort = {},
): Promise<IPCResultWithAppError<SkillInstallOutcome[]>> {
  if (!parseGitHubSource(source))
    return { success: false, error: 'Invalid source.' };
  if (options.signal?.aborted)
    return {
      success: false,
      error: 'The skill install was cancelled.',
      data: [],
    };
  return runSkillMutation(() =>
    installSkillsReportingUnlocked(source, skillNames, options),
  );
}

async function installSkillsReportingUnlocked(
  source: string,
  skillNames: readonly string[],
  options: { readonly keepExisting?: boolean } & SkillUpdateAbort,
): Promise<IPCResultWithAppError<SkillInstallOutcome[]>> {
  const outcomes: SkillInstallOutcome[] = [];
  const { signal, beforeCommit } = options;
  let commitFenceError: unknown;
  let hasCommitFenceError = false;
  const fence = (): void => {
    try {
      beforeCommit?.();
    } catch (error) {
      commitFenceError = error;
      hasCommitFenceError = true;
      throw error;
    }
  };
  try {
    const parsed = parseGitHubSource(source);
    if (!parsed) {
      return { success: false, error: 'Invalid source.' };
    }

    const { owner, repo, branch, subPath } = parsed;
    signal?.throwIfAborted();
    const token = await getGitHubToken();
    signal?.throwIfAborted();
    const { tree, resolvedBranch } = await fetchGitHubTree(
      owner,
      repo,
      token,
      branch,
      signal,
    );

    // Discover skills to get their sourcePaths
    const { skills } = await discoverSkillsFromGitHub(
      owner,
      repo,
      resolvedBranch,
      subPath,
      signal,
    );

    const normalizedSource = `${owner}/${repo}`;
    const sourceId = deriveSourceId('github', normalizedSource);
    const sourceDir = getSourceDir(sourceId);

    // Refuse, or finish a v1 migration, before inspecting or writing metadata.
    signal?.throwIfAborted();
    const lockRead = await readCommittedLockStatus();
    signal?.throwIfAborted();
    if (lockRead.status === 'refused') throw lockRead.error;
    assertLockWritable();

    // Rule K1: keep-existing leaves a source's own metadata as it is (including
    // metadata a v1 migration just created). Re-check abort and commit fence
    // synchronously after this await so expiry never writes source.json (CAN-9911 S6).
    const keepMetadata =
      options.keepExisting === true &&
      (await fsp.access(getSourceMetadataPath(sourceId)).then(
        () => true,
        () => false,
      ));
    signal?.throwIfAborted();
    fence();

    // Ensure source directory exists and write source.json
    fs.mkdirSync(sourceDir, { recursive: true });
    if (!keepMetadata)
      writeSourceMetadata(sourceId, {
        type: 'github',
        sourceId,
        url: `https://github.com/${normalizedSource}`,
        owner,
        repo,
      });

    const now = new Date().toISOString();

    for (const skillName of skillNames) {
      const skill = resolveDiscoveredSkill(skills, skillName);
      if (typeof skill === 'string') {
        outcomes.push({ name: skillName, outcome: skill });
        continue;
      }

      // Fetch tree SHA for version tracking. Rule K2: before the publish,
      // so no I/O await sits between the publish and its lock entry.
      const hash = await fetchSkillFolderHash(
        owner,
        repo,
        skill.sourcePath,
        resolvedBranch,
        signal,
      );
      const sanitized = sanitizeName(skill.name);
      const published = await installSkill(
        owner,
        repo,
        resolvedBranch,
        skill,
        tree,
        sourceDir,
        token,
        {
          ...(options.keepExisting !== undefined && {
            keepExisting: options.keepExisting,
          }),
          ...(signal && { signal }),
          ...(beforeCommit && { beforeCommit: fence }),
        },
      );
      if (published === 'kept') {
        // A folder the catalog doesn't list (no lock entry) isn't a skill
        // the person has: it is in the way, not kept.
        const listed =
          readLockFile().skills[getLockKey(sourceId, sanitized)] !== undefined;
        outcomes.push({
          name: skillName,
          outcome: listed ? 'kept' : 'occupied',
        });
        continue;
      }

      // Recorded right after its own publish, before the next download.
      addLockEntry(sourceId, sanitized, {
        sourceId,
        source: normalizedSource,
        sourceType: 'github',
        sourceUrl: `https://github.com/${normalizedSource}`,
        skillPath: skill.sourcePath,
        skillFolderHash: hash || '',
        installedAt: now,
        updatedAt: now,
      });
      setSkillUpdateStatus(sourceId, sanitized, false);
      outcomes.push({ name: skillName, outcome: 'installed' });
    }

    return { success: true, data: outcomes };
  } catch (error) {
    if (
      outcomes.length === 0 &&
      hasCommitFenceError &&
      error === commitFenceError
    )
      throw error;
    if (outcomes.length === 0 && signal?.aborted) {
      return {
        success: false,
        error: 'The skill install was cancelled.',
        data: outcomes,
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    const peer = skillStorePeer();
    return {
      success: false,
      error: message,
      data: outcomes,
      ...(peer
        ? await peerFailureReport(peer, error, 'skill.install')
        : reportInstallFailure(error, 'skill.install')),
    };
  }
}

/** Production uninstall boundary shares the mutation lock with updates and edits. */
export async function removeSkillForContext(
  sourceId: string,
  skillName: string,
  context?: WorkspaceContext,
  validateCurrent?: () => Promise<void>,
): Promise<IPCResult<void>> {
  return runSkillMutation(async () => {
    try {
      const localId = `${sourceId}/${skillName}`;
      // A record that can't be read could name this skill.
      const pending = await recoverInterruptedUninstalls();
      if (pending.has(UNREAD_UNINSTALL) || pending.has(localId.toLowerCase()))
        return { success: false, error: PENDING_UNINSTALL_ERROR };
      if (!isCustomSourceId(sourceId) && !isBuiltinSourceId(sourceId)) {
        const lockRead = await readCommittedLockStatus();
        if (lockRead.status === 'refused')
          return { success: false, error: lockRead.error.message };
      }
      const binding = await prepareSkillUninstall(localId, context);
      return await removeSkillUnlocked(
        sourceId,
        skillName,
        binding,
        validateCurrent,
      );
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

async function removeSkillUnlocked(
  sourceId: string,
  skillName: string,
  binding: SkillRemovalBinding | null,
  validateCurrent?: () => Promise<void>,
): Promise<IPCResult<void>> {
  if (isBuiltinSourceId(sourceId)) {
    return { success: false, error: 'Built-in skills cannot be removed.' };
  }
  try {
    const skillDir = validateSkillPath(sourceId, skillName);
    if (!skillDir) {
      return { success: false, error: 'Invalid skill path.' };
    }
    // A refused lock fails the removal before the folder is deleted.
    if (!isCustomSourceId(sourceId)) assertLockWritable();
    const localId = `${sourceId}/${skillName}`;
    const lockEntry = (): SkillLockEntry | null =>
      isCustomSourceId(sourceId)
        ? null
        : (readLockFile().skills[getLockKey(sourceId, skillName)] ?? null);
    // Read before any await: an install that takes no skill lock and writes
    // its own entry meanwhile is never recorded as this uninstall's.
    const lock = lockEntry();
    // A peer host classifies the source (its lock entry is the provenance)
    // before the checks below, which cover the wait, so nothing new awaits
    // between them and the rename. A custom source is never an installed one,
    // so under a peer it is answered here (main's own port is unbound).
    const peer = skillStorePeer();
    const installed = !peer
      ? undefined
      : isCustomSourceId(sourceId)
        ? false
        : await peer.isInstalledSkillSourceId(
            sourceId,
            lock
              ? { sourceType: lock.sourceType, source: lock.source }
              : undefined,
          );
    const identity = await entryIdentity(skillDir);
    // The caller's check runs last: nothing from here to the rename awaits.
    await validateCurrent?.();
    // An install that takes no skill lock may have replaced the folder or
    // written its entry meanwhile; it keeps both.
    if (
      entryIdentitySync(skillDir) !== identity ||
      !sameJson(lockEntry(), lock)
    )
      return { success: false, error: SKILL_CHANGED_ERROR };
    // The link goes first: a store that can't be read or written refuses the
    // removal before the folder is deleted.
    const shareLinks = readSkillShareLinksFile().links;
    const link = shareLinks[localId];
    const clearsLink =
      link !== undefined &&
      !keepsInstalledCloudCopyLink(sourceId, localId, link, installed);
    // Written before anything changes, so a restart finishes or undoes it.
    const id = randomUUID();
    const intent: UninstallIntent = {
      version: 1,
      sourceId,
      skillName,
      identity,
      link: clearsLink ? link : null,
      binding,
      lock,
    };
    writeFileAtomicallySync(uninstallIntentPath(id), JSON.stringify(intent), {
      encoding: 'utf8',
      mode: 0o600, // Receipt data: owner-only.
      durable: true,
    });
    if (clearsLink) {
      delete shareLinks[localId];
      writeSkillShareLinks(shareLinks);
    }
    if (intent.identity !== null) {
      // One rename is the commit point: the name never shows a part delete.
      try {
        fs.renameSync(skillDir, uninstallTrashPath(sourceId, id));
      } catch (error) {
        if (clearsLink) writeSkillRemoteMetadataUnlocked(localId, link);
        await fsp.rm(uninstallIntentPath(id), { force: true });
        throw error;
      }
      // A share that read this skill before gets no link, even if the flush
      // fails and a copy lands at the name before the record is finished.
      logSkillLinkMove(localId, null);
      await syncDirectory(getSourceDir(sourceId));
    }
    await finishUninstall(id, intent);
    return { success: true, data: undefined };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: message };
  }
}

/** In the pending set for a record that couldn't be read; never a local id. */
const UNREAD_UNINSTALL = '';
const PENDING_UNINSTALL_ERROR =
  'Skill unavailable (local-conflict). An interrupted uninstall of this skill is still being finished. Try again.';
const SKILL_CHANGED_ERROR =
  'Skill unavailable (local-conflict). The skill changed while it was being uninstalled. Try again.';
/** An uninstall in progress, in the skills root, which nothing lists. */
const UNINSTALL_INTENT_PREFIX = '.canopy-uninstall-';
/** Only a record an uninstall writes; another file with the prefix gates nothing. */
const isUninstallIntentName = (name: string): boolean =>
  name.endsWith('.json') &&
  isGenerated(name.slice(0, -'.json'.length), UNINSTALL_INTENT_PREFIX);
/** A removed skill folder, beside its old name, until it is deleted. */
const UNINSTALL_TRASH_PREFIX = '.canopy-skill-uninstall-';

interface UninstallIntent {
  version: 1;
  sourceId: string;
  skillName: string;
  /** What held the name when the uninstall began; null when nothing did. */
  identity: string | null;
  /** The link the uninstall cleared, put back if it is undone. */
  link: ShareRemoteMetadata | null;
  binding: SkillRemovalBinding | null;
  /** The lock entry it removes; another install's entry is left alone. */
  lock: SkillLockEntry | null;
}

const uninstallIntentPath = (id: string): string =>
  path.join(getSkillsRootDir(), `${UNINSTALL_INTENT_PREFIX}${id}.json`);

const uninstallTrashPath = (sourceId: string, id: string): string =>
  path.join(getSourceDir(sourceId), `${UNINSTALL_TRASH_PREFIX}${id}`);

/**
 * What sits at a path, without following a link, so a symlinked skill is told
 * apart from its target; null when nothing does. Birth time as in
 * folderIdentity.
 */
const identityOf = (stats: fs.BigIntStats | null | undefined): string | null =>
  stats ? `${stats.dev}:${stats.ino}:${stats.birthtimeNs}` : null;

async function entryIdentity(target: string): Promise<string | null> {
  return identityOf(
    await fsp.lstat(target, { bigint: true }).catch(ifMissing(null)),
  );
}

/** The same, read with no await between it and the caller's next step. */
const entryIdentitySync = (target: string): string | null =>
  identityOf(fs.lstatSync(target, { bigint: true, throwIfNoEntry: false }));

function isUninstallIntent(value: unknown): value is UninstallIntent {
  if (!isRecord(value)) return false;
  const { binding } = value;
  return (
    value.version === 1 &&
    typeof value.sourceId === 'string' &&
    typeof value.skillName === 'string' &&
    validateSkillPath(value.sourceId, value.skillName) !== null &&
    !isBuiltinSourceId(value.sourceId) &&
    (value.identity === null || typeof value.identity === 'string') &&
    (value.link === null ||
      parseShareRemoteMetadata(value.link) !== undefined) &&
    (value.lock === null || isRecord(value.lock)) &&
    (binding === null ||
      (isRecord(binding) &&
        typeof binding.accountId === 'string' &&
        isInstallReceipt(binding.receipt)))
  );
}

/** Compared as the record stores them: a JSON round trip. */
const sameJson = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * An exit before the uninstall cleared its link: clear it while it is still
 * the recorded one, whatever is at the name now. A share delete clears a
 * stored link before it takes it out of the record.
 */
function dropRecordedLink(intent: UninstallIntent): void {
  const localId = `${intent.sourceId}/${intent.skillName}`;
  const links = readSkillShareLinksFile().links;
  if (links[localId] && sameJson(links[localId], intent.link)) {
    delete links[localId];
    writeSkillShareLinks(links);
  }
}

/** The steps after the folder left its name; each is a no-op when repeated. */
async function finishUninstall(
  id: string,
  intent: UninstallIntent,
): Promise<void> {
  const { sourceId, skillName } = intent;
  // A share that read this skill before gets no link; a repeat is harmless.
  logSkillLinkMove(`${sourceId}/${skillName}`, null);
  dropRecordedLink(intent);
  // A lock that can't be read keeps the record, and the next run retries.
  const lockRead = readLockFileStatus();
  if (intent.lock && lockRead.status !== 'ok' && lockRead.status !== 'missing')
    throw new Error('The skills lock could not be read.');
  // Checked with no await before the writes: an install that takes no skill
  // lock and holds the name now keeps its entry and update status, even one
  // whose entry matches the recorded one. The compare uses that same read;
  // removeLockEntry's own write-path read is CAN-9931.
  if (entryIdentitySync(getSkillDir(sourceId, skillName)) === null) {
    if (
      !isCustomSourceId(sourceId) &&
      sameJson(
        lockEntriesOf(lockRead).skills[getLockKey(sourceId, skillName)] ?? null,
        intent.lock,
      )
    )
      removeLockEntry(sourceId, skillName);
    removeSkillUpdateStatus(sourceId, skillName);
  }
  await forgetUninstalledCopy(intent);
  await fsp.rm(uninstallTrashPath(sourceId, id), {
    recursive: true,
    force: true,
  });
  // Clean up empty source directory (only source.json remaining). Sync, as
  // before: nothing can write into it between the check and the delete.
  const sourceDir = getSourceDir(sourceId);
  let remaining: string[] | null;
  try {
    remaining = fs.readdirSync(sourceDir);
  } catch (error) {
    remaining = ifMissing(null)(error);
  }
  if (remaining?.every((name) => name === 'source.json'))
    fs.rmSync(sourceDir, { recursive: true, force: true });
  await fsp.rm(uninstallIntentPath(id), { force: true });
}

/**
 * The subscription ledger names every share this copy came from, and its
 * receipt is marked removed under the account that installed it. A ledger or
 * receipt that can't be written throws, so the record stays for the next run.
 */
async function forgetUninstalledCopy(intent: UninstallIntent): Promise<void> {
  const localId = `${intent.sourceId}/${intent.skillName}`;
  if (isCustomSourceId(intent.sourceId))
    await recordSharedItemLocalUninstallDurably({ kind: 'skill', localId });
  if (intent.binding) await recordSkillRemoval(intent.binding, localId);
}

/**
 * Finishes or undoes every uninstall an exit interrupted, under the mutation
 * lock. The same thing still at the name: undone, and its link put back
 * unless the link store has one or its share was deleted. Nothing there: the
 * removal is finished. Something else there: that install owns the name, its
 * lock entry and update status; this copy's ledger entry and receipt still go,
 * then its trash and record. A record that
 * can't be parsed is kept aside for support and gates nothing. Returns the
 * lowercased local ids whose uninstall couldn't be finished.
 */
async function recoverInterruptedUninstalls(
  abort?: SkillUpdateAbort,
): Promise<Set<string>> {
  const root = getSkillsRootDir();
  const pending = new Set<string>();
  const names = await fsp.readdir(root).catch(ifMissing<string[]>([]));
  let aborted = false;
  const commit = (): void => {
    try {
      abort?.beforeCommit?.();
    } catch (error) {
      aborted = true;
      throw error;
    }
  };
  for (const name of names) {
    if (!isUninstallIntentName(name)) continue;
    abort?.signal?.throwIfAborted();
    const id = name.slice(UNINSTALL_INTENT_PREFIX.length, -'.json'.length);
    const file = path.join(root, name);
    let intent: UninstallIntent | null = null;
    try {
      intent = await readUninstallIntent(file);
      if (intent === null) {
        commit();
        await fsp.rename(file, `${file}.unreadable`);
        logMainProcessWarn(
          `[skills] Kept an unreadable interrupted uninstall record aside (${id})`,
        );
        continue;
      }
      const current = await entryIdentity(
        getSkillDir(intent.sourceId, intent.skillName),
      );
      if (current === null) {
        commit();
        await finishUninstall(id, intent);
      } else if (
        current !== intent.identity ||
        !(await undoUninstall(id, intent, commit))
      ) {
        commit();
        // Another install took the name: this copy's link, ledger entry and
        // receipt still go, and its lock entry and update status stay with
        // that install.
        dropRecordedLink(intent);
        await forgetUninstalledCopy(intent);
        await fsp.rm(uninstallTrashPath(intent.sourceId, id), {
          recursive: true,
          force: true,
        });
        await fsp.rm(file, { force: true });
      }
    } catch (error) {
      if (aborted) throw error;
      // A record not yet read could name any skill; the next run retries.
      pending.add(
        intent
          ? `${intent.sourceId}/${intent.skillName}`.toLowerCase()
          : UNREAD_UNINSTALL,
      );
      logMainProcessWarn(
        `[skills] An interrupted skill uninstall could not be finished (${id}, ${isErrnoException(error) ? (error.code ?? 'unknown') : 'unknown'})`,
      );
    }
  }
  return pending;
}

/** Null when the record can't be parsed; a read error throws, to retry later. */
async function readUninstallIntent(
  file: string,
): Promise<UninstallIntent | null> {
  const stats = await fsp.lstat(file);
  if (!stats.isFile()) return null;
  const text = await fsp.readFile(file, 'utf8');
  try {
    const intent: unknown = JSON.parse(text);
    return isUninstallIntent(intent) ? intent : null;
  } catch {
    return null;
  }
}

/** False, with nothing changed, when another folder took the name meanwhile. */
async function undoUninstall(
  id: string,
  intent: UninstallIntent,
  beforeCommit?: () => void,
): Promise<boolean> {
  const localId = `${intent.sourceId}/${intent.skillName}`;
  const current = readSkillShareLinks()[localId];
  const deleted = await readDeletedRemotes();
  // An install that takes no skill lock may have replaced the folder during
  // that read; nothing below awaits before its writes.
  if (
    entryIdentitySync(getSkillDir(intent.sourceId, intent.skillName)) !==
    intent.identity
  )
    return false;
  beforeCommit?.();
  if (intent.link && current === undefined) {
    // A deleted share, or a list that can't be read, gets no link back.
    if (deleted !== null && !deleted.has(intent.link.remoteId))
      writeSkillRemoteMetadataUnlocked(localId, intent.link);
  } else if (current && deleted?.has(current.remoteId)) {
    // A share delete that couldn't clear this link left it behind.
    const links = readSkillShareLinksFile().links;
    delete links[localId];
    writeSkillShareLinks(links);
  }
  await fsp.rm(uninstallIntentPath(id), { force: true });
  return true;
}

/**
 * Lists a deleted share's remote when an interrupted uninstall names its
 * link, or can't be read, before any link is cleared: undoing it then puts no
 * link back, whichever step an exit stops at. One that can't be parsed is
 * never undone.
 */
async function listRemoteForUninstalls(
  remoteId: string,
  abort?: SkillUpdateAbort,
): Promise<void> {
  const root = getSkillsRootDir();
  for (const name of await fsp.readdir(root).catch(ifMissing([]))) {
    abort?.signal?.throwIfAborted();
    if (!isUninstallIntentName(name)) continue;
    const intent = await readUninstallIntent(path.join(root, name)).catch(
      () => undefined,
    );
    abort?.signal?.throwIfAborted();
    if (intent === undefined || intent?.link?.remoteId === remoteId) {
      await recordDeletedRemote(remoteId, abort);
      return;
    }
  }
}

/**
 * Takes a deleted share's link out of every interrupted uninstall, after its
 * remote is listed and the stored links are cleared, so undoing one never
 * puts it back.
 */
async function forgetRemoteInUninstalls(
  remoteId: string,
  abort?: SkillUpdateAbort,
): Promise<void> {
  const root = getSkillsRootDir();
  for (const name of await fsp.readdir(root).catch(ifMissing([]))) {
    abort?.signal?.throwIfAborted();
    if (!isUninstallIntentName(name)) continue;
    const file = path.join(root, name);
    const intent = await readUninstallIntent(file).catch(() => null);
    abort?.signal?.throwIfAborted();
    if (intent?.link?.remoteId === remoteId) {
      abort?.beforeCommit?.();
      // A rewrite that fails still restores no link: the remote is listed.
      await writeFileAtomically(
        file,
        JSON.stringify({ ...intent, link: null }),
        { durable: true, mode: 0o600 },
      ).catch((error: unknown) =>
        logMainProcessWarn(
          `[skills] An interrupted uninstall record kept a deleted share's link; its remote is listed (${isErrnoException(error) ? (error.code ?? 'unknown') : 'unknown'})`,
        ),
      );
    }
  }
}

/** Owner's queued maintenance pass: v1 migration, save and uninstall recovery. */
export function recoverSkillStore(): Promise<void> {
  if (!ownsSkillStoreMaintenance()) return Promise.resolve();
  return runSkillMutation(async () => {
    if (!ownsSkillStoreMaintenance()) return;
    await readCommittedLockStatus();
    await recoverInterruptedCustomSaves();
    await recoverInterruptedUninstalls();
    notifySkillStoreChanged();
  });
}

let uninstallRecoveryQueued = false;

/** Listing never waits for recovery; the next refresh shows its result. */
function queueUninstallRecovery(): void {
  if (uninstallRecoveryQueued) return;
  uninstallRecoveryQueued = true;
  void runSkillMutation(async () => {
    uninstallRecoveryQueued = false;
    await recoverInterruptedUninstalls();
    notifySkillStoreChanged();
  }).catch((error: unknown) =>
    logMainProcessWarn('[skills] Skill uninstall recovery failed', error),
  );
}

/**
 * For installers that don't hold the skill lock, so recovery can't run: any
 * uninstall record refuses, and the next locked step finishes it.
 */
export async function assertNoUninstallRecord(): Promise<void> {
  const names = await fsp
    .readdir(getSkillsRootDir())
    .catch(ifMissing<string[]>([]));
  if (names.some(isUninstallIntentName))
    throw new Error(PENDING_UNINSTALL_ERROR);
}

/**
 * For an installer that writes custom skills under names it picks: refuses
 * while an uninstall it might collide with can't be finished. Under the
 * mutation lock.
 */
export async function assertNoPendingUninstall(
  abort?: SkillUpdateAbort,
): Promise<void> {
  if ((await recoverInterruptedUninstalls(abort)).size > 0)
    throw new Error(PENDING_UNINSTALL_ERROR);
}

/**
 * Whether uninstalling keeps a skill's link to its cloud copy (CAN-6943):
 * only for a skill installed from GitHub, a URL or a local folder whose cloud
 * copy's consent names that same copy. The copy stays in the account, and a
 * reinstall finds it again instead of starting a second one. Every other
 * link, a custom skill's included, goes with the skill as before.
 */
function keepsInstalledCloudCopyLink(
  sourceId: string,
  localId: string,
  link: ShareRemoteMetadata,
  installed = isInstalledSkillSourceId(sourceId),
): boolean {
  if (!installed) return false;
  const consent =
    CloudCopyConsentStore.inSkillsRoot(getSkillsRootDir()).get(localId);
  return (
    consent !== null &&
    consent.remoteId === link.remoteId &&
    consent.accountId === link.accountId
  );
}

const MAX_CUSTOM_SKILL_FILES = 100;

/**
 * Validate a custom skill's supporting-file set. Returns the normalized
 * files or an error string. Runs before any disk mutation so an invalid
 * payload never leaves a half-written skill directory.
 */
function normalizeCustomSkillFiles(
  files: SkillEditableFile[],
):
  | { files: Array<{ rel: string; content: string | null }> }
  | { error: string } {
  if (files.length > MAX_CUSTOM_SKILL_FILES) {
    return {
      error: `A skill can have at most ${MAX_CUSTOM_SKILL_FILES} files.`,
    };
  }
  const seen = new Set<string>();
  const normalized: Array<{ rel: string; content: string | null }> = [];
  for (const file of files) {
    const rel = (file.path || '').trim();
    const pathError = getSkillFilePathValidationError(rel);
    if (pathError) {
      return { error: pathError };
    }
    const lower = rel.toLowerCase();
    if (seen.has(lower)) {
      return { error: `Duplicate file path "${rel}".` };
    }
    seen.add(lower);
    normalized.push({ rel, content: file.content ?? null });
  }
  const lowerPaths = normalized.map((f) => f.rel.toLowerCase());
  for (const { rel } of normalized) {
    const prefix = `${rel.toLowerCase()}/`;
    if (lowerPaths.some((other) => other.startsWith(prefix))) {
      return {
        error: `File "${rel}" conflicts with a folder of the same name.`,
      };
    }
  }
  return { files: normalized };
}

async function alignSkillFilePathCasing(
  skillDir: string,
  filePath: string,
): Promise<void> {
  let parent = skillDir;
  for (const segment of filePath.split('/')) {
    const entries = await fsp.readdir(parent, { withFileTypes: true });
    const existing =
      entries.find((entry) => entry.name === segment) ??
      entries.find(
        (entry) => entry.name.toLowerCase() === segment.toLowerCase(),
      );
    if (!existing) return;

    const desiredPath = path.join(parent, segment);
    if (existing.name !== segment) {
      const existingPath = path.join(parent, existing.name);
      const temporaryPath = path.join(
        skillDir,
        `.canopy-case-rename-${randomUUID()}`,
      );
      await fsp.rename(existingPath, temporaryPath);
      await fsp.rename(temporaryPath, desiredPath);
    }
    parent = desiredPath;
  }
}

async function buildCustomSkillStage(
  stagingDir: string,
  sourceSkillDir: string | null,
  skillContent: string,
  normalizedFiles: Array<{
    rel: string;
    content: string | null;
  }> | null,
): Promise<void> {
  if (
    normalizedFiles?.some(
      ({ rel }) => rel.split('/')[0]?.toLowerCase() === 'skill.md',
    )
  ) {
    throw new Error('SKILL.md is reserved for the main skill file.');
  }

  if (sourceSkillDir) {
    await fsp.cp(sourceSkillDir, stagingDir, {
      recursive: true,
      dereference: false,
      errorOnExist: true,
      force: false,
    });
    await fsp.rm(path.join(stagingDir, 'SKILL.md'), {
      recursive: true,
      force: true,
    });
  } else {
    await fsp.mkdir(stagingDir);
  }

  await fsp.writeFile(path.join(stagingDir, 'SKILL.md'), skillContent, 'utf-8');

  if (!normalizedFiles) return;

  const existingFiles = await collectSkillFiles(stagingDir);
  const existingPaths = new Set(
    existingFiles.map((relativePath) => relativePath.toLowerCase()),
  );
  for (const { rel } of normalizedFiles) {
    if (existingPaths.has(rel.toLowerCase())) {
      await alignSkillFilePathCasing(stagingDir, rel);
    }
  }

  for (const { rel, content } of normalizedFiles) {
    // A null content means "keep the existing file as-is" (binary or
    // oversized files the editor cannot round-trip).
    if (content === null) continue;
    const absolute = resolveSkillFilePath(stagingDir, rel);
    if (!absolute) {
      throw new Error(`Invalid file path "${rel}".`);
    }
    const segments = rel.split('/');
    let parent = stagingDir;
    for (const segment of segments.slice(0, -1)) {
      parent = path.join(parent, segment);
      try {
        const parentStats = await fsp.lstat(parent);
        if (parentStats.isSymbolicLink() || !parentStats.isDirectory()) {
          await fsp.rm(parent, { recursive: true, force: true });
        }
      } catch (error) {
        if (!hasFileSystemErrorCode(error, 'ENOENT')) throw error;
      }
      await fsp.mkdir(parent, { recursive: true });
    }
    try {
      const targetStats = await fsp.lstat(absolute);
      if (targetStats.isSymbolicLink() || targetStats.isDirectory()) {
        await fsp.rm(absolute, { recursive: true, force: true });
      }
    } catch (error) {
      if (!hasFileSystemErrorCode(error, 'ENOENT')) throw error;
    }
    await fsp.writeFile(absolute, content, 'utf-8');
  }

  const keep = new Set(normalizedFiles.map((file) => file.rel.toLowerCase()));
  await removeObsoleteSkillEntries(stagingDir, keep);
}

const CUSTOM_STAGE_PREFIX = '.canopy-skill-stage-';
/** Holds the old copy a save moved aside until the save commits. */
const CUSTOM_SWAP_PREFIX = '.canopy-skill-swap-';
/** A finished swap renamed here is only ever deleted. */
const CUSTOM_TRASH_PREFIX = '.canopy-skill-trash-';
/** An old copy recovery could not put back; kept for a person. */
const CUSTOM_KEPT_PREFIX = '.canopy-skill-kept-';
/** Written into the swap once the new copy is in place and flushed. */
const SWAP_COMMITTED = '.committed';

let customSaveRecoveryQueued = false;

/** Renamed out of the recovery namespace first, so a part delete is never read. */
async function discardSwap(swapDir: string): Promise<void> {
  const trash = path.join(
    path.dirname(swapDir),
    `${CUSTOM_TRASH_PREFIX}${randomUUID()}`,
  );
  await fsp.rename(swapDir, trash);
  await fsp.rm(trash, { recursive: true, force: true });
}

const swapId = (name: string): string => name.slice(CUSTOM_SWAP_PREFIX.length);

/**
 * Written into a swap once recovery has claimed its old name: the claim's
 * dev and inode, so a restart resumes only the folder it created.
 */
const SWAP_CLAIMED = '.claimed';

/** Treats only a missing path as `fallback`; any other error retries later. */
const ifMissing =
  <T>(fallback: T) =>
  (error: unknown): T => {
    if (
      hasFileSystemErrorCode(error, 'ENOENT') ||
      hasFileSystemErrorCode(error, 'ENOTDIR')
    )
      return fallback;
    throw error;
  };

/**
 * Recovery's path check, as strict as isSafeMutationPath (which reads any
 * error resolving the root as unsafe): false only for a real refusal (a
 * link, a non-folder or an escape); any other error throws, so the swap and
 * its pending copy stay, and saves wait for the next clean run.
 */
async function isSafeRecoveryPath(target: string): Promise<boolean> {
  const root = path.resolve(getSkillsRootDir());
  const resolved = path.resolve(target);
  if (resolved === root || !isPathInside(root, resolved)) return false;
  const canonicalRoot = await fsp.realpath(root).catch(ifMissing(null));
  if (canonicalRoot === null) return true;
  let current = root;
  for (const segment of path.relative(root, resolved).split(path.sep)) {
    current = path.join(current, segment);
    const stats = await fsp.lstat(current).catch(ifMissing(null));
    if (stats === null) return true;
    if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
    const canonical = await fsp.realpath(current);
    if (canonical !== canonicalRoot && !isPathInside(canonicalRoot, canonical))
      return false;
  }
  return true;
}

/**
 * A real folder's identity; a symlink or anything else has none. The birth
 * time tells a folder made later apart, as Linux reuses a freed inode at
 * once. A file system that reports none (0) compares by device and inode:
 * failing closed there would refuse every rename and restore.
 * shortcut: a folder made on the freed inode within the same coarse clock
 * tick (up to ~10 ms on Linux) still matches; add an in-folder marker if a
 * real writer can race that close.
 */
async function folderIdentity(target: string): Promise<string | null> {
  const stats = await fsp
    .lstat(target, { bigint: true })
    .catch(ifMissing(null));
  return stats?.isDirectory()
    ? `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`
    : null;
}

/**
 * Whether a `.claimed` record names this folder. A record an earlier build
 * wrote holds only dev:ino and matches by those, for the one upgrade window.
 */
function claimMatches(recorded: string, current: string | null): boolean {
  return (
    recorded === current ||
    (recorded.split(':').length === 2 &&
      current?.startsWith(`${recorded}:`) === true)
  );
}

/**
 * Written durably into a rename's swap before the old copy moves aside: the
 * link and receipt the rename moves, so recovery can put them right.
 */
const SWAP_ORIGIN = '.origin';

interface SkillOriginIntent {
  version: 1;
  from: string;
  to: string;
  /** The new copy's folder identity, which its stage keeps through the move. */
  stage: string;
  link: SkillLinkMove | null;
  receipt: SkillOriginPlan | null;
}

function isSkillOriginIntent(value: unknown): value is SkillOriginIntent {
  if (!isRecord(value)) return false;
  const { link, receipt } = value;
  return (
    value.version === 1 &&
    typeof value.from === 'string' &&
    isSafeSegment(value.from) &&
    typeof value.to === 'string' &&
    isSafeSegment(value.to) &&
    typeof value.stage === 'string' &&
    (link === null ||
      (isRecord(link) &&
        parseShareRemoteMetadata(link.remote) !== undefined &&
        (link.previousDestination === null ||
          parseShareRemoteMetadata(link.previousDestination) !== undefined))) &&
    (receipt === null || isSkillOriginPlan(receipt))
  );
}

/** None for an edit or an earlier build's swap; a damaged one throws. */
async function readOriginIntent(
  swapDir: string,
): Promise<SkillOriginIntent | null> {
  const file = path.join(swapDir, SWAP_ORIGIN);
  const stats = await fsp.lstat(file).catch(ifMissing(null));
  // A folder is an earlier build's old copy of a skill named `.origin`.
  if (stats === null || stats.isDirectory()) return null;
  if (!stats.isFile()) throw new Error('Unreadable custom skill save intent');
  const intent: unknown = JSON.parse(await fsp.readFile(file, 'utf8'));
  if (!isSkillOriginIntent(intent))
    throw new Error('Unreadable custom skill save intent');
  return intent;
}

function createRecoveryCommit(abort?: SkillUpdateAbort): {
  readonly check: () => void;
  readonly commit: () => void;
  readonly isAborted: () => boolean;
} {
  let aborted = false;
  return {
    check: () => abort?.signal?.throwIfAborted(),
    commit: () => {
      try {
        abort?.signal?.throwIfAborted();
        abort?.beforeCommit?.();
      } catch (error) {
        aborted = true;
        throw error;
      }
    },
    isAborted: () => aborted || abort?.signal?.aborted === true,
  };
}

type RecoveryCommit = ReturnType<typeof createRecoveryCommit>;

/**
 * Takes a deleted share's remote out of every pending intent, so no recovery
 * can put its link back. False when the remote must be listed instead: a
 * swap or its intent can't be read, or an intent moved its link, whose plan
 * still puts the new name's earlier link back.
 */
async function forgetRemoteInIntents(
  remoteId: string,
  abort?: SkillUpdateAbort,
): Promise<boolean> {
  const sourceDir = getSourceDir(CUSTOM_SOURCE_ID);
  let forgotten = true;
  const guard = createRecoveryCommit(abort);
  const names = await fsp.readdir(sourceDir).catch((error: unknown) => {
    if (!hasFileSystemErrorCode(error, 'ENOENT')) forgotten = false;
    return [];
  });
  guard.check();
  for (const name of names) {
    if (!isGenerated(name, CUSTOM_SWAP_PREFIX)) continue;
    guard.check();
    const swapDir = path.join(sourceDir, name);
    try {
      // Recovery never reconciles a swap it skips, nor a committed one.
      if (!(await isSafeRecoveryPath(swapDir))) continue;
      guard.check();
      const committed = await fsp
        .lstat(path.join(swapDir, SWAP_COMMITTED))
        .then(() => true, ifMissing(false));
      const intent = committed ? null : await readOriginIntent(swapDir);
      guard.check();
      const link = intent?.link;
      if (!intent || !link) continue;
      if (link.remote.remoteId === remoteId) forgotten = false;
      else if (link.previousDestination?.remoteId === remoteId) {
        guard.commit();
        await writeOriginIntent(swapDir, {
          ...intent,
          link: { ...link, previousDestination: null },
        });
      }
    } catch (error) {
      if (guard.isAborted()) throw error;
      forgotten = false;
    }
  }
  return forgotten;
}

/**
 * Puts a rename's link and receipt right for where its new copy is. The
 * rollback and recovery share it, and it is safe to repeat. Only the folder
 * the save staged is the new copy: another writer's at the name is not.
 */
async function reconcileOrigin(
  intent: SkillOriginIntent,
  swapDir: string,
  // The old name holds another writer's folder: the link never goes back there.
  keptAside = false,
  guard?: RecoveryCommit,
): Promise<void> {
  const sourceDir = getSourceDir(CUSTOM_SOURCE_ID);
  const to = path.join(sourceDir, intent.to);
  if ((await folderIdentity(to)) === intent.stage) {
    guard?.check();
    // An exit left the new copy live beside the old: never an organization
    // copy without its receipt. Its own live alias isn't recorded again, so
    // an older hash never goes back over a later update's.
    const binding =
      intent.receipt && (await skillOriginBinding(intent.receipt));
    guard?.check();
    if (binding !== 'foreign') {
      if (intent.receipt && binding === 'unbound') {
        guard?.commit();
        await applySkillInstallOriginCopy(intent.receipt);
      }
      return;
    }
    guard?.commit();
    // Another origin holds the name, so the first commit would have refused:
    // this save's own copy goes aside for a person, and the rename is undone.
    await fsp.rename(
      to,
      path.join(sourceDir, `${CUSTOM_KEPT_PREFIX}${randomUUID()}`),
    );
    await syncDirectory(sourceDir);
  }
  guard?.check();
  // The link goes back only to the folder the restore put at the old name:
  // another skill may hold that name since.
  const claim = keptAside
    ? null
    : await fsp
        .readFile(path.join(swapDir, SWAP_CLAIMED), 'utf8')
        .catch(ifMissing(null));
  const restoreSource =
    claim !== null &&
    claimMatches(
      claim,
      await folderIdentity(path.join(sourceDir, intent.from)),
    );
  // Only an empty name proves the alias is this rename's alone: an install
  // that took the name since may have bound it, and dropping that binding
  // would read its copy as personal.
  const empty = await fsp.lstat(to).then(() => false, ifMissing(true));
  // A list that can't be read restores no link at all: it fails closed.
  const deleted = await readDeletedRemotes();
  guard?.check();
  try {
    if (empty && intent.receipt) {
      guard?.commit();
      await undoSkillInstallOriginCopy(intent.receipt);
    }
  } finally {
    // The link is undone even when the receipt undo fails.
    if (!guard?.isAborted() && intent.link) {
      // Another writer's folder never gets the name's earlier link:
      // keep-in-step would upload it to that cloud copy (CAN-8028). Checked
      // again last, with no await before the write: an install that takes no
      // skill lock may have filled the name during the awaits (CAN-7921).
      const stillEmpty =
        empty && (await fsp.lstat(to).then(() => false, ifMissing(true)));
      undoSkillRemoteMove(
        `${CUSTOM_SOURCE_ID}/${intent.from}`,
        `${CUSTOM_SOURCE_ID}/${intent.to}`,
        intent.link,
        restoreSource,
        stillEmpty,
        (remoteId) => deleted === null || deleted.has(remoteId),
        guard?.commit,
      );
    }
  }
}

/**
 * A kept-aside swap's old name holds another writer's folder, or none: the
 * link the rename left there goes, or keep-in-step would upload that folder
 * to this cloud copy.
 */
function dropKeptAsideLink(
  intent: SkillOriginIntent,
  beforeCommit?: () => void,
): void {
  if (!intent.link) return;
  const from = `${CUSTOM_SOURCE_ID}/${intent.from}`;
  const { links, damagedBytes } = readSkillShareLinksFile();
  if (links[from]?.remoteId !== intent.link.remote.remoteId) return;
  delete links[from];
  beforeCommit?.();
  writeSkillShareLinks(links, damagedBytes);
  logMainProcessWarn(
    "[skills] A share link was removed: an interrupted rename's old name now holds another skill",
  );
}

/**
 * Puts a swap's old copy back under its name. The name is claimed with a
 * plain mkdir, as a package install reserves one, and the claim's identity
 * is recorded in the swap; the copy's entries then move into the claim, so
 * nothing is ever renamed onto an existing folder (which Windows refuses). A
 * restart resumes only the folder it recorded, and a recorded claim that
 * has vanished reads as taken. Returns false when the name is taken, a path
 * or (unless trusted) an entry is a symlink, or another writer already put an
 * entry in the claim (the rest stays in the swap); any other failure throws,
 * keeping the swap and its record for the next run.
 */
async function restoreIntoClaim(
  swapDir: string,
  moved: string,
  to: string,
  // Only for the folder this save just took out: moving a link entry moves
  // the link, not its target.
  trustEntryLinks = false,
  guard?: RecoveryCommit,
): Promise<boolean> {
  const from = path.join(swapDir, moved);
  const record = path.join(swapDir, SWAP_CLAIMED);
  if (!(await isSafeRecoveryPath(from)) || !(await isSafeRecoveryPath(to)))
    return false;
  guard?.check();
  // SKILL.md moves last: listing, the editor and a package install's reuse
  // check see the folder only once it is whole.
  // In any case: macOS and Windows volumes resolve `skill.md` as SKILL.md.
  const isMain = (entry: string): number =>
    Number(entry.toLowerCase() === 'skill.md');
  const entries = (await fsp.readdir(from)).sort(
    (x, y) => isMain(x) - isMain(y),
  );
  guard?.check();
  if (!trustEntryLinks)
    for (const entry of entries) {
      guard?.check();
      if ((await fsp.lstat(path.join(from, entry))).isSymbolicLink())
        return false;
    }
  const recorded = await fsp.readFile(record, 'utf8').catch(ifMissing(null));
  guard?.check();
  if (recorded !== null) {
    // A resume only into the folder recorded: a vanished claim, or another
    // folder at the name, keeps the copy aside.
    if (!claimMatches(recorded, await folderIdentity(to))) return false;
  } else {
    guard?.commit();
    try {
      await fsp.mkdir(to);
    } catch (error) {
      if (hasFileSystemErrorCode(error, 'EEXIST')) return false;
      throw error;
    }
    let claim: string | null = null;
    try {
      claim = await folderIdentity(to);
      if (claim === null) return false;
      // The old folder's mode, which mkdir's default would widen.
      await fsp.chmod(to, (await fsp.lstat(from)).mode & 0o7777);
      await writeFileAtomically(record, claim, { durable: true });
    } catch (error) {
      // With no record naming it, a retry would read the claim as taken:
      // undo the empty folder this run made. A non-recursive rmdir refuses
      // one another writer has filled.
      const recordedNow = await fsp
        .readFile(record, 'utf8')
        .catch(ifMissing(null));
      if (
        recordedNow === null &&
        (claim === null || (await folderIdentity(to)) === claim)
      )
        await fsp.rmdir(to);
      throw error;
    }
  }
  for (const entry of entries) {
    guard?.check();
    const dest = path.join(to, entry);
    // An installer that takes no skill lock may have written here.
    if (await fsp.lstat(dest).then(() => true, ifMissing(false))) return false;
    guard?.commit();
    await fsp.rename(path.join(from, entry), dest);
  }
  // The moves are durable before the swap can go; a failed flush keeps the
  // swap and its record, so the next run resumes.
  await syncDirectory(to);
  await syncDirectory(path.dirname(swapDir));
  guard?.commit();
  await fsp.rmdir(from);
  return true;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Only names a save generates: a user folder sharing a prefix is left alone. */
const isGenerated = (name: string, prefix: string): boolean =>
  name.startsWith(prefix) && UUID_PATTERN.test(name.slice(prefix.length));

/**
 * Finishes or undoes a custom save an exit interrupted. Runs under the
 * mutation lock, so no save is in flight. It never deletes a live skill
 * folder: leftover staging and trash go, a committed swap drops the old copy
 * it held, and an uncommitted one puts the old copy back only under a valid
 * name that is still free; otherwise the swap is kept aside for a person. An
 * earlier layout's `.canopy-skill-backup-*` is kept too. Returns the old
 * copies' names whose swap a failure left unresolved, and whether a swap
 * couldn't even be listed, so its name is unknown.
 */
async function recoverInterruptedCustomSaves(
  abort?: SkillUpdateAbort,
): Promise<{
  unresolved: Set<string>;
  unidentified: boolean;
}> {
  const sourceDir = getSourceDir(CUSTOM_SOURCE_ID);
  const unresolved = new Set<string>();
  let unidentified = false;
  const guard = createRecoveryCommit(abort);
  // Only a missing folder is empty: any other listing error could hide a
  // swap, so every save waits for the next successful listing.
  const names = await fsp.readdir(sourceDir).catch((error: unknown) => {
    if (!hasFileSystemErrorCode(error, 'ENOENT')) unidentified = true;
    return [];
  });
  guard.check();
  for (const name of names) {
    guard.check();
    const entryPath = path.join(sourceDir, name);
    let pending: string[] = [];
    let listed = false;
    let origin: SkillOriginIntent | null = null;
    try {
      const leftover =
        isGenerated(name, CUSTOM_STAGE_PREFIX) ||
        isGenerated(name, CUSTOM_TRASH_PREFIX);
      if (!leftover && !isGenerated(name, CUSTOM_SWAP_PREFIX)) continue;
      // The check a save applies, over every component: nothing is touched
      // through a link or outside the skills folder.
      if (!(await isSafeRecoveryPath(entryPath))) {
        logMainProcessWarn(
          '[skills] Custom skill save recovery skipped an unsafe folder',
        );
        continue;
      }
      if (leftover) {
        guard.commit();
        await fsp.rm(entryPath, { recursive: true, force: true });
        continue;
      }
      const inside = await fsp.readdir(entryPath, { withFileTypes: true });
      guard.check();
      listed = true;
      // Any child but the markers, a legacy `.helper` included; a file, such
      // as an interrupted atomic write's temp, never is the old copy.
      const copies = inside
        .filter((item) => !item.isFile() && item.name !== SWAP_COMMITTED)
        .map((item) => item.name);
      const [moved] = copies;
      const committed = inside.some((item) => item.name === SWAP_COMMITTED);
      if (moved && !committed) pending = copies;
      // Read before anything moves: one that can't be read keeps the swap.
      if (!committed)
        origin = await readOriginIntent(entryPath).catch((error: unknown) => {
          // Its names are unknown, so every save waits.
          unidentified = true;
          throw error;
        });
      guard.check();
      if (moved && !committed) {
        // The rule a package install applies, not a new custom name's: an
        // installed skill may be named `Build_Helper`.
        const restored =
          copies.length === 1 &&
          isSafeCapabilityPackagePath(moved) &&
          (await restoreIntoClaim(
            entryPath,
            moved,
            path.join(sourceDir, moved),
            false,
            guard,
          ));
        if (!restored) {
          // Settled first: a failure keeps the swap for the next run, but
          // never a link the exit left at the old name.
          if (origin) {
            try {
              await reconcileOrigin(origin, entryPath, true, guard);
            } finally {
              if (!guard.isAborted()) dropKeptAsideLink(origin, guard.commit);
            }
          }
          guard.commit();
          await fsp.rename(
            entryPath,
            path.join(sourceDir, `${CUSTOM_KEPT_PREFIX}${swapId(name)}`),
          );
          logMainProcessWarn(
            `[skills] Kept an interrupted custom skill save aside (${swapId(name)})`,
          );
          continue;
        }
      }
      if (origin) await reconcileOrigin(origin, entryPath, false, guard);
      guard.commit();
      await discardSwap(entryPath);
    } catch (error) {
      if (guard.isAborted()) throw error;
      // Lowercased: macOS and Windows volumes resolve a case variant as it.
      for (const copy of [...pending, origin?.from, origin?.to])
        if (copy) unresolved.add(copy.toLowerCase());
      if (isGenerated(name, CUSTOM_SWAP_PREFIX) && !listed) unidentified = true;
      logMainProcessWarn(
        `[skills] An interrupted custom skill save could not be recovered (${name.startsWith(CUSTOM_SWAP_PREFIX) ? swapId(name) : 'staging'}, ${isErrnoException(error) ? (error.code ?? 'unknown') : 'unknown'})`,
      );
    }
  }
  // Every swap and uninstall settled: no recovery is left to restore a
  // listed link. A root that can't be read keeps the list.
  const rootNames = await fsp
    .readdir(getSkillsRootDir())
    .catch(ifMissing<string[]>([]))
    .catch(() => null);
  abort?.signal?.throwIfAborted();
  if (
    unresolved.size === 0 &&
    !unidentified &&
    rootNames !== null &&
    !rootNames.some(isUninstallIntentName) &&
    rootNames.includes(DELETED_SHARE_REMOTES_FILE)
  ) {
    abort?.beforeCommit?.();
    await fsp.rm(getDeletedShareRemotesPath(), { force: true }).catch(() => {});
  }
  return { unresolved, unidentified };
}

/** Listing never waits for recovery; the next refresh shows its result. */
function queueCustomSaveRecovery(): void {
  if (customSaveRecoveryQueued) return;
  customSaveRecoveryQueued = true;
  void runSkillMutation(async () => {
    customSaveRecoveryQueued = false;
    await recoverInterruptedCustomSaves();
    notifySkillStoreChanged();
  });
}

/**
 * Swaps a built stage in. The stage is flushed, the old copy waits in a swap
 * folder, the new copy moves in and the folder is flushed, the share link
 * moves, and only then is the swap marked committed. A failure before the
 * marker is written undoes every step; once it is written the save stands,
 * since the new copy is already flushed in place.
 */
function writeOriginIntent(
  swapDir: string,
  origin: SkillOriginIntent,
): Promise<void> {
  return writeFileAtomically(
    path.join(swapDir, SWAP_ORIGIN),
    JSON.stringify(origin),
    // Receipt data: owner-only, as the receipt store writes it.
    { durable: true, mode: 0o600 },
  );
}

async function commitCustomSkillStage(
  stagingDir: string,
  targetDir: string,
  sourceSkillDir: string | null,
  swapDir: string,
  origin?: SkillOriginIntent,
  planned?: SkillRenamePlan,
): Promise<void> {
  // The old copy keeps its name inside the swap, beside the markers; in any
  // case, as macOS and Windows volumes resolve a variant as the marker.
  const reserved = (dir: string | null): dir is string =>
    dir !== null &&
    [SWAP_COMMITTED, SWAP_CLAIMED, SWAP_ORIGIN].includes(
      path.basename(dir).toLowerCase(),
    );
  if (reserved(sourceSkillDir))
    throw new Error(
      `Couldn't save this skill because ${path.basename(sourceSkillDir)} is a reserved name. Save its content as a new skill with another name.`,
    );
  if (reserved(targetDir))
    throw new Error(
      'Choose another name. .committed, .claimed and .origin are reserved.',
    );
  const sourceDir = path.dirname(targetDir);
  const asideDir = sourceSkillDir
    ? path.join(swapDir, path.basename(sourceSkillDir))
    : null;
  let originalMoved = false;
  let stagedMoved = false;
  let originMoved = false;
  let originWritten = false;
  await syncTreeDurably(stagingDir);
  try {
    if (sourceSkillDir && asideDir) {
      await fsp.mkdir(swapDir);
      await syncDirectory(sourceDir);
      // Before the rename moves anything: every exit from here leaves it.
      if (origin) {
        await writeOriginIntent(swapDir, origin);
        originWritten = true;
      }
      await fsp.rename(sourceSkillDir, asideDir);
      originalMoved = true;
    }
    await fsp.rename(stagingDir, targetDir);
    stagedMoved = true;
    await syncDirectory(sourceDir);
    if (origin) {
      const from = `${CUSTOM_SOURCE_ID}/${origin.from}`;
      const to = `${CUSTOM_SOURCE_ID}/${origin.to}`;
      // Refused before anything is undone: the rollback leaves an outside
      // edit as found. The links are read last, with no await before the move.
      if (planned && (await skillOriginSnapshot(from)) !== planned.origin)
        throw new Error(
          "Couldn't rename the skill because its install record changed. Try again.",
        );
      const links = readSkillShareLinks();
      if (
        planned &&
        Object.entries(planned.links).some(
          ([id, link]) =>
            JSON.stringify(links[id] ?? null) !== JSON.stringify(link),
        )
      )
        throw new Error(
          "Couldn't rename the skill because its share link changed. Try again.",
        );
      originMoved = true;
      if (origin.link) moveSkillRemoteMetadata(from, to, origin.link.remote);
      if (origin.receipt) await applySkillInstallOriginCopy(origin.receipt);
    }
    if (originalMoved) await fsp.mkdir(path.join(swapDir, SWAP_COMMITTED));
  } catch (error) {
    // The link never moved: recovery mustn't undo it, which would take an
    // outside link with its remote id off the new name. If this write fails,
    // recovery undoes as before.
    if (originWritten && !originMoved && origin?.link)
      await writeOriginIntent(swapDir, { ...origin, link: null }).catch(
        () => {},
      );
    try {
      // This save's own copy goes, a new skill's included, so a retry isn't
      // refused as a duplicate. It leaves the live path in one rename, so an
      // exit never leaves part of it there.
      const failedCopy = path.join(
        sourceDir,
        `${CUSTOM_TRASH_PREFIX}${randomUUID()}`,
      );
      if (stagedMoved) await fsp.rename(targetDir, failedCopy);
      // A failed flush, or a taken name, keeps the receipt: never an org
      // copy without one.
      if (originalMoved && sourceSkillDir) {
        // Through a claim, as recovery restores (it flushes the claim and
        // this folder): an installer that takes no skill lock may have
        // reserved the freed name, and a plain rename would replace it.
        // A taken name leaves the uncommitted swap for recovery.
        if (
          !(await restoreIntoClaim(
            swapDir,
            path.basename(sourceSkillDir),
            sourceSkillDir,
            true,
          ))
        )
          throw new Error(
            "Couldn't restore the original skill because another skill took its name. It's kept in a .canopy-skill-kept folder in your custom skills folder.",
          );
      } else await syncDirectory(sourceDir);
      // Recovery deletes a trash folder left behind.
      if (stagedMoved)
        await fsp
          .rm(failedCopy, { recursive: true, force: true })
          .catch(() => {});
      // Only now: an organization copy is never left without its receipt.
      if (origin && originMoved) await reconcileOrigin(origin, swapDir);
    } catch (rollbackError) {
      // The uncommitted swap stays for recovery to put the original back.
      const originalMessage =
        error instanceof Error ? error.message : String(error);
      const rollbackMessage =
        rollbackError instanceof Error
          ? rollbackError.message
          : String(rollbackError);
      throw new Error(
        `${originalMessage} (restoring the original skill also failed: ${rollbackMessage})`,
      );
    }
    if (originalMoved) await discardSwap(swapDir).catch(() => {});
    throw error;
  }

  if (!originalMoved) return;
  // Committed: a flush or cleanup failure from here on is only logged, and
  // recovery finishes a swap left behind.
  try {
    await syncDirectory(swapDir);
    await discardSwap(swapDir);
  } catch (error) {
    logMainProcessWarn(
      `[skills] A saved custom skill's old copy was left for recovery (${isErrnoException(error) ? (error.code ?? 'unknown') : 'unknown'})`,
    );
  }
}

interface SaveCustomSkillOptions {
  preservedMetadata?: Record<string, unknown>;
}

export async function saveCustomSkill(
  payload: SaveCustomSkillRequest,
  options: SaveCustomSkillOptions = {},
): Promise<IPCResultWithAppError<{ name: string }>> {
  return runSkillMutation(async () => {
    // A skill still partly in a swap is refused: an editor that loaded it
    // earlier may hold files only the swap has. A swap that can't be listed
    // could hold any skill, so every save waits for it.
    const { unresolved, unidentified } = await recoverInterruptedCustomSaves();
    if (
      unidentified ||
      [payload.name, payload.originalName].some(
        (name) => name !== undefined && unresolved.has(name.toLowerCase()),
      )
    )
      return {
        success: false,
        error:
          "Couldn't save this skill while an interrupted save is being recovered. Try again.",
      };
    const uninstalling = await recoverInterruptedUninstalls();
    if (
      uninstalling.has(UNREAD_UNINSTALL) ||
      [payload.name, payload.originalName].some(
        (name) =>
          name !== undefined &&
          uninstalling.has(`${CUSTOM_SOURCE_ID}/${name}`.toLowerCase()),
      )
    )
      return { success: false, error: PENDING_UNINSTALL_ERROR };
    return saveCustomSkillUnlocked(payload, options);
  });
}

async function saveCustomSkillUnlocked(
  payload: SaveCustomSkillRequest,
  options: SaveCustomSkillOptions,
): Promise<IPCResultWithAppError<{ name: string }>> {
  let stagingDir: string | null = null;
  try {
    const skillName = payload.name || '';
    const nameError = getCustomSkillNameValidationError(skillName);
    if (nameError) {
      return { success: false, error: nameError };
    }
    const description = (payload.description || '').trim();
    if (!description) {
      return { success: false, error: 'Skill description is required.' };
    }

    // Validate the supporting-file set before any disk mutation.
    let normalizedFiles: Array<{
      rel: string;
      content: string | null;
    }> | null = null;
    if (payload.files) {
      const result = normalizeCustomSkillFiles(payload.files);
      if ('error' in result) {
        return { success: false, error: result.error };
      }
      normalizedFiles = result.files;
    }

    await assertStoredSkillContext(
      `${CUSTOM_SOURCE_ID}/${payload.originalName || skillName}`,
    );
    await assertStoredSkillContext(`${CUSTOM_SOURCE_ID}/${skillName}`);
    const targetDir = validateSkillPath(CUSTOM_SOURCE_ID, skillName);
    if (!targetDir) {
      return { success: false, error: 'Invalid skill name.' };
    }

    const originalName = payload.originalName || '';
    const isRename = !!originalName && originalName !== skillName;
    let oldDir: string | null = null;

    if (originalName) {
      oldDir = validateSkillPath(CUSTOM_SOURCE_ID, originalName);
      if (!oldDir) {
        return { success: false, error: 'Invalid original skill name.' };
      }
      if (!fs.existsSync(oldDir)) {
        return {
          success: false,
          error: `Original skill "${originalName}" does not exist.`,
        };
      }
    }

    const skillsRoot = getSkillsRootDir();
    if (!(await isSafeMutationPath(skillsRoot, targetDir))) {
      return {
        success: false,
        error: 'Skill directory is unsafe to modify.',
      };
    }
    if (
      oldDir &&
      oldDir !== targetDir &&
      !(await isSafeMutationPath(skillsRoot, oldDir))
    ) {
      return {
        success: false,
        error: 'Original skill directory is unsafe to modify.',
      };
    }

    const sourceDir = getSourceDir(CUSTOM_SOURCE_ID);
    fs.mkdirSync(sourceDir, { recursive: true });
    if (!fs.existsSync(getSourceMetadataPath(CUSTOM_SOURCE_ID))) {
      writeSourceMetadata(CUSTOM_SOURCE_ID, {
        type: 'custom',
        sourceId: CUSTOM_SOURCE_ID,
        url: '',
      });
    }

    if (isRename) {
      if (!oldDir) {
        return { success: false, error: 'Invalid original skill name.' };
      }
      if (fs.existsSync(targetDir)) {
        return {
          success: false,
          error: `A skill named "${skillName}" already exists.`,
        };
      }
    } else if (!originalName && fs.existsSync(targetDir)) {
      return {
        success: false,
        error: `A skill named "${skillName}" already exists.`,
      };
    }

    const frontmatterObj: Record<string, unknown> = {
      name: skillName,
      description,
    };
    if (payload.extraMetadata) {
      for (const [rawKey, rawValue] of Object.entries(payload.extraMetadata)) {
        const key = rawKey.trim();
        if (!key || /\s/.test(key)) continue;
        if (key === 'name' || key === 'description') continue;
        const value = (rawValue ?? '').trim();
        if (!value) continue;
        frontmatterObj[key] = value;
      }
    } else if (payload.preservedMetadata ?? options.preservedMetadata) {
      for (const [key, value] of Object.entries(
        payload.preservedMetadata ?? options.preservedMetadata ?? {},
      )) {
        if (key === 'name' || key === 'description') continue;
        if (!key.trim() || /\s/.test(key) || value === undefined) continue;
        frontmatterObj[key] = value;
      }
    }

    const frontmatter = yaml.dump(frontmatterObj, { lineWidth: -1 }).trimEnd();
    const body = payload.body || '';
    const trailingNewline = body.endsWith('\n') ? '' : '\n';
    const content = `---\n${frontmatter}\n---\n\n${body}${trailingNewline}`;

    const sourceSkillDir = originalName ? oldDir : null;
    stagingDir = path.join(sourceDir, `${CUSTOM_STAGE_PREFIX}${randomUUID()}`);
    const swapDir = path.join(
      sourceDir,
      `${CUSTOM_SWAP_PREFIX}${randomUUID()}`,
    );
    await buildCustomSkillStage(
      stagingDir,
      sourceSkillDir,
      content,
      normalizedFiles,
    );
    let origin: SkillOriginIntent | undefined;
    let planned: SkillRenamePlan | undefined;
    if (isRename) {
      // Planned before the swap: the receipt's context check may read the
      // cloud, and nothing has moved yet.
      const from = `${CUSTOM_SOURCE_ID}/${originalName}`;
      const to = `${CUSTOM_SOURCE_ID}/${skillName}`;
      // Read before the plan: a change after it is one the commit refuses.
      const binding = await skillOriginSnapshot(from);
      const peer = skillStorePeer();
      const receipt = (
        peer
          ? await peer.skillResourceContextEnabled()
          : skillResourceContextEnabled()
      )
        ? ((await planSkillInstallOriginCopy(from, to)) ?? null)
        : null;
      const links = readSkillShareLinks();
      const remote = links[from] ?? null;
      const link = remote
        ? { remote, previousDestination: links[to] ?? null }
        : null;
      planned = {
        links: { [from]: remote, [to]: links[to] ?? null },
        origin: binding,
      };
      const stage = await folderIdentity(stagingDir);
      if (!stage) throw new Error('Invalid skill stage.');
      origin = {
        version: 1,
        from: originalName,
        to: skillName,
        stage,
        link,
        receipt,
      };
    }
    await commitCustomSkillStage(
      stagingDir,
      targetDir,
      sourceSkillDir,
      swapDir,
      origin,
      planned,
    );
    stagingDir = null;
    // Committed: a share that read the old name now links the new one.
    if (isRename)
      logSkillLinkMove(
        `${CUSTOM_SOURCE_ID}/${originalName}`,
        `${CUSTOM_SOURCE_ID}/${skillName}`,
      );

    return { success: true, data: { name: skillName } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const peer = skillStorePeer();
    return {
      success: false,
      error: message,
      ...(peer
        ? await peerFailureReport(peer, error, 'skill.save_custom')
        : reportInstallFailure(error, 'skill.save_custom')),
    };
  } finally {
    if (stagingDir) {
      try {
        await fsp.rm(stagingDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup only.
      }
    }
  }
}

function hashRawSkill(rawSkill: string | Uint8Array): string {
  return createHash('sha256').update(rawSkill).digest('hex');
}

function ensureCustomSourceMetadata(): void {
  const sourceDir = getSourceDir(CUSTOM_SOURCE_ID);
  fs.mkdirSync(sourceDir, { recursive: true });
  if (!fs.existsSync(getSourceMetadataPath(CUSTOM_SOURCE_ID))) {
    writeSourceMetadata(CUSTOM_SOURCE_ID, {
      type: 'custom',
      sourceId: CUSTOM_SOURCE_ID,
      url: '',
    });
  }
}

function resolveAvailableCustomSkillName(
  baseName: string,
  rawSkill: string,
  reusableIds?: ReadonlySet<string>,
  excludedIds?: ReadonlySet<string>,
): {
  skillName: string;
  existingMatch: boolean;
} {
  const sanitized = sanitizeName(baseName || '');
  if (!sanitized || sanitized === 'unnamed-skill') {
    throw new Error('Skill name is required.');
  }

  const desiredHash = hashRawSkill(rawSkill);
  for (let attempt = 1; attempt < 10_000; attempt += 1) {
    const candidate = attempt === 1 ? sanitized : `${sanitized}-${attempt}`;
    const candidateDir = validateSkillPath(CUSTOM_SOURCE_ID, candidate);
    if (!candidateDir) {
      throw new Error('Invalid skill name.');
    }
    if (!fs.existsSync(candidateDir)) {
      return { skillName: candidate, existingMatch: false };
    }
    // A folder without SKILL.md, such as a claim a restore is filling, is
    // taken, never written into.
    const existing = safeReadText(path.join(candidateDir, 'SKILL.md'));
    const candidateId = `${CUSTOM_SOURCE_ID}/${candidate}`;
    if (
      existing !== null &&
      (!reusableIds || reusableIds.has(candidateId)) &&
      !excludedIds?.has(candidateId) &&
      hashRawSkill(existing) === desiredHash
    ) {
      return { skillName: candidate, existingMatch: true };
    }
  }

  throw new Error(`Unable to find an available name for "${sanitized}".`);
}

function parseCustomSkillId(skillId: string): string | null {
  const prefix = `${CUSTOM_SOURCE_ID}/`;
  const skillName = skillId.startsWith(prefix)
    ? skillId.slice(prefix.length)
    : skillId;
  if (!isSafeSegment(skillName)) {
    return null;
  }
  return skillName;
}

/** `readRawSkill`'s identity rule: custom, built-in or a local-folder install (CAN-9911). */
export function parseRawSkillIdentity(
  skillId: string,
): { sourceId: string; skillName: string } | null {
  const lastSlash = skillId.lastIndexOf('/');
  if (lastSlash < 0) {
    const skillName = parseCustomSkillId(skillId);
    return skillName ? { sourceId: CUSTOM_SOURCE_ID, skillName } : null;
  }

  const sourceId = skillId.slice(0, lastSlash);
  const skillName = skillId.slice(lastSlash + 1);
  if (!isSafeSegment(sourceId) || !isSafeSegment(skillName)) return null;
  if (isBuiltinSourceId(sourceId) || isCustomSourceId(sourceId)) {
    return { sourceId, skillName };
  }

  const lockEntry = readLockFile().skills[getLockKey(sourceId, skillName)];
  return lockEntry?.sourceType === 'local' && lockEntry.sourceId === sourceId
    ? { sourceId, skillName }
    : null;
}

export async function readRawSkill(skillId: string): Promise<string> {
  const identity = parseRawSkillIdentity(skillId);
  if (!identity) {
    throw new Error('Invalid skill id.');
  }
  return readSkillFileOf(identity, skillId);
}

/** The lock sources an installed skill's cloud copy may come from (CAN-6943). */
const INSTALLED_CLOUD_COPY_SOURCE_TYPES: readonly string[] = [
  'github',
  'url',
  'local',
];

/**
 * The SKILL.md of a skill installed from GitHub, a URL or a local folder, for
 * its cloud copy (CAN-6943): only a lock entry of that source, read through
 * the same guarded path as `readRawSkill`. `readRawSkill` itself keeps
 * reading local-folder installs only, so its other callers are unchanged.
 */
export async function readInstalledSkillForCloudCopy(
  skillId: string,
): Promise<string> {
  return readSkillFileOf(installedCloudCopyIdentity(skillId), skillId);
}

/** Entries a folder fingerprint walks before it refuses: twice the package cap. */
const INSTALLED_FINGERPRINT_MAX_ENTRIES = 2 * 1024;

/**
 * A fingerprint of an installed skill's whole folder (CAN-6943): every
 * path, each file's SHA-256 and each link's target, without following links.
 * Its cloud copy's consent records it, so a change to any supporting file,
 * not only SKILL.md, shows the copy as out of date. Same identity and folder
 * checks as `readInstalledSkillForCloudCopy`.
 */
export async function fingerprintInstalledSkillForCloudCopy(
  skillId: string,
): Promise<string> {
  const { sourceId, skillName } = installedCloudCopyIdentity(skillId);
  await assertStoredSkillContext(`${sourceId}/${skillName}`);
  const resolved = await resolveCanonicalSkillDirForRead(sourceId, skillName);
  if (resolved.status !== 'ok') throw new Error('Invalid skill id.');
  const fingerprint = createHash('sha256');
  let entries = 0;
  const walk = async (dir: string, relativeDir: string): Promise<void> => {
    for (const name of (await fsp.readdir(dir)).sort()) {
      entries += 1;
      if (entries > INSTALLED_FINGERPRINT_MAX_ENTRIES)
        throw new Error('This skill has too many files to compare.');
      const absolute = path.join(dir, name);
      const relative = relativeDir === '' ? name : `${relativeDir}/${name}`;
      const stats = await fsp.lstat(absolute);
      if (stats.isSymbolicLink()) {
        fingerprint.update(
          `link\0${relative}\0${await fsp.readlink(absolute)}\n`,
        );
      } else if (stats.isDirectory()) {
        fingerprint.update(`dir\0${relative}\n`);
        await walk(absolute, relative);
      } else if (stats.isFile()) {
        const content = createHash('sha256')
          .update(await fsp.readFile(absolute))
          .digest('hex');
        fingerprint.update(`file\0${relative}\0${content}\n`);
      } else {
        fingerprint.update(`other\0${relative}\n`);
      }
    }
  };
  await walk(resolved.path, '');
  return fingerprint.digest('hex');
}

function installedCloudCopyIdentity(skillId: string): {
  sourceId: string;
  skillName: string;
} {
  const lastSlash = skillId.lastIndexOf('/');
  const sourceId = skillId.slice(0, Math.max(lastSlash, 0));
  const skillName = skillId.slice(lastSlash + 1);
  if (
    lastSlash < 0 ||
    !isSafeSegment(sourceId) ||
    !isSafeSegment(skillName) ||
    isBuiltinSourceId(sourceId) ||
    isCustomSourceId(sourceId)
  )
    throw new Error('Invalid skill id.');
  const lockEntry = readLockFile().skills[getLockKey(sourceId, skillName)];
  if (
    lockEntry === undefined ||
    lockEntry.sourceId !== sourceId ||
    !INSTALLED_CLOUD_COPY_SOURCE_TYPES.includes(lockEntry.sourceType)
  )
    throw new Error('Invalid skill id.');
  return { sourceId, skillName };
}

async function readSkillFileOf(
  identity: { sourceId: string; skillName: string },
  skillId: string,
): Promise<string> {
  const { sourceId, skillName } = identity;
  await assertStoredSkillContext(`${sourceId}/${skillName}`);
  const resolvedSkillDir = await resolveCanonicalSkillDirForRead(
    sourceId,
    skillName,
  );
  if (resolvedSkillDir.status === 'invalid') {
    throw new Error('Invalid skill id.');
  }
  const notFoundError = isCustomSourceId(sourceId)
    ? `Custom skill "${skillId}" not found.`
    : `Skill "${skillId}" not found.`;
  if (resolvedSkillDir.status === 'missing') {
    throw new Error(notFoundError);
  }
  const skillDir = resolvedSkillDir.path;
  const skillMdPath = path.join(skillDir, 'SKILL.md');
  try {
    const stats = await fsp.lstat(skillMdPath);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new Error(notFoundError);
    }
  } catch (error) {
    if (hasFileSystemErrorCode(error, 'ENOENT')) {
      throw new Error(notFoundError);
    }
    throw error;
  }
  return fsp.readFile(skillMdPath, 'utf-8');
}

/** Main import boundary: authorize source bytes and persist scoped provenance. */
export async function writeRawSkillForContext(
  input: WriteRawSkillRequest,
  abort?: SkillUpdateAbort,
): Promise<WriteRawSkillResult> {
  // A peer host is asked once, before anything else is read.
  const peer = skillStorePeer();
  const peerEnabled = peer
    ? await peer.skillResourceContextEnabled()
    : undefined;
  abort?.signal?.throwIfAborted();
  const enabled = (): boolean => peerEnabled ?? skillResourceContextEnabled();
  if (input.replaceInstalled !== undefined) {
    if (
      !enabled() ||
      typeof input.sourceRemoteId !== 'string' ||
      !input.sourceRemoteId.trim() ||
      input.publicShare !== undefined
    )
      throw skillWriteError(
        'replacement-unsupported',
        'Open the scoped skill on an updated device and review it again.',
      );
    validateReplacement(input.replaceInstalled);
  }
  // A share write picks its own name, so any interrupted uninstall that can't
  // be finished holds it back: it could otherwise take that uninstall's name.
  if (!enabled()) {
    await assertNoUninstallRecord();
    return writeRawSkill(input, abort?.beforeCommit);
  }
  // Capture before waiting for another mutation or doing any network reads.
  const snapshot = await skillContextSnapshot();
  return runSkillMutation(async () => {
    abort?.signal?.throwIfAborted();
    await assertSkillContextSnapshot(snapshot);
    abort?.signal?.throwIfAborted();
    await assertNoPendingUninstall(abort);
    abort?.signal?.throwIfAborted();
    if (input.sourceRemoteId) {
      // A collection member rides on the collection's subscription.
      return writeSharedSkillForContext(input.sourceRemoteId, {
        subscribe: input.inCollection !== true,
        replacement: input.replaceInstalled,
        snapshot,
        abort,
      });
    }
    if (input.publicShare !== undefined) {
      // The origin arrives over IPC; its shape is checked before any field is
      // used, so a malformed payload reads as an invalid id rather than a
      // TypeError or a misleading "changed" rejection.
      if (!isPublicShareSkillOrigin(input.publicShare))
        throw new Error('Invalid share id.');
      return writePublicShareSkillForContext(input.publicShare, abort);
    }
    throw new Error('A shared skill source is required.');
  });
}

function isPublicShareSkillOrigin(
  value: unknown,
): value is PublicShareSkillOrigin {
  return (
    typeof value === 'object' &&
    value !== null &&
    'externalId' in value &&
    typeof value.externalId === 'string' &&
    'contentHash' in value &&
    typeof value.contentHash === 'string' &&
    (!('collection' in value) ||
      value.collection === undefined ||
      isPublicShareSkillOrigin(value.collection))
  );
}

function skillWriteError(code: SkillWriteFailureCode, message: string): Error {
  return new Error(`Skill unavailable (${code}). ${message}`);
}

function validateReplacement(
  value: unknown,
): asserts value is NonNullable<WriteRawSkillRequest['replaceInstalled']> {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('skillName' in value) ||
    typeof value.skillName !== 'string' ||
    getCustomSkillNameValidationError(value.skillName) ||
    !('expectedLocalContentHash' in value) ||
    typeof value.expectedLocalContentHash !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(value.expectedLocalContentHash) ||
    !('expectedSourceContentHash' in value) ||
    typeof value.expectedSourceContentHash !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(value.expectedSourceContentHash) ||
    ('expectedSourcePackageDigest' in value &&
      value.expectedSourcePackageDigest !== undefined &&
      !isPipelinePackageDigest(value.expectedSourcePackageDigest))
  )
    throw skillWriteError(
      'invalid-replacement',
      'Refresh and review the installed skill again.',
    );
}

function assertReviewedSource(
  detail: SharedSkillSource,
  replacement: NonNullable<WriteRawSkillRequest['replaceInstalled']>,
): void {
  if (
    hashRawSkill(detail.rawSkill) !==
      replacement.expectedSourceContentHash.toLowerCase() ||
    detail.package?.digest !== replacement.expectedSourcePackageDigest
  )
    throw skillWriteError(
      'source-conflict',
      'The shared skill changed. Refresh and review it again.',
    );
}

/** Refuse links at every level, including SKILL.md, immediately before a rename. */
function replacementFile(skillName: string): string {
  const target = validateSkillPath(CUSTOM_SOURCE_ID, skillName);
  if (!target)
    throw skillWriteError(
      'invalid-replacement',
      'The installed skill path is invalid.',
    );
  const file = path.join(target, 'SKILL.md');
  const root = path.resolve(getSkillsRootDir());
  try {
    let current = root;
    for (const segment of ['', ...path.relative(root, file).split(path.sep)]) {
      if (segment) current = path.join(current, segment);
      const stat = fs.lstatSync(current);
      if (
        stat.isSymbolicLink() ||
        (current === file ? !stat.isFile() : !stat.isDirectory())
      )
        throw skillWriteError(
          'invalid-replacement',
          'The installed skill path is unsafe.',
        );
    }
  } catch (error) {
    if (hasFileSystemErrorCode(error, 'ENOENT'))
      throw skillWriteError(
        'missing-copy',
        'The installed copy is missing. Restore it and review the skill again.',
      );
    throw error;
  }
  return file;
}

async function replaceSharedSkill(
  detail: SharedSkillSource,
  aliases: ReadonlySet<string>,
  replacement: NonNullable<WriteRawSkillRequest['replaceInstalled']>,
  snapshot: string,
  subscribe: boolean,
  abort?: SkillUpdateAbort,
): Promise<WriteRawSkillResult> {
  const skillName = replacement.skillName;
  const skillId = `${CUSTOM_SOURCE_ID}/${skillName}`;
  if (!aliases.has(skillId))
    throw skillWriteError(
      'review-required',
      'This copy does not belong to the shared skill. Refresh and review it again.',
    );
  assertReviewedSource(detail, replacement);
  const file = replacementFile(skillName);
  const directory = path.dirname(file);
  const journal = path.join(directory, SKILL_REPLACEMENT_JOURNAL);
  const stage = path.join(directory, '.canopy-shared-update-stage');
  const oldBytes = await fsp.readFile(file);
  const oldHash = hashRawSkill(oldBytes);
  const nextHash = hashRawSkill(detail.rawSkill);
  if (oldHash !== replacement.expectedLocalContentHash.toLowerCase())
    throw skillWriteError(
      'local-conflict',
      'Your installed skill changed. Refresh and review your edits again.',
    );

  // An interrupted attempt is never replayed from stored source bytes or grants.
  // A fresh explicit review reauthorizes the same alias and reconciles its receipt.
  // Ordinary Install remains blocked by the receipt, even after an interruption.
  if (fs.existsSync(journal)) {
    const stat = await fsp.lstat(journal);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw skillWriteError(
        'recovery-required',
        'The interrupted update could not be verified. Restore the installed copy and try again.',
      );
    let pending: unknown;
    try {
      pending = JSON.parse(await fsp.readFile(journal, 'utf8'));
    } catch {
      throw skillWriteError(
        'recovery-required',
        'The interrupted update could not be read. Restore the installed copy and try again.',
      );
    }
    if (
      typeof pending !== 'object' ||
      pending === null ||
      !('version' in pending) ||
      pending.version !== 1 ||
      !('remoteId' in pending) ||
      pending.remoteId !== detail.id ||
      !('previousHash' in pending) ||
      typeof pending.previousHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(pending.previousHash) ||
      !('nextHash' in pending) ||
      typeof pending.nextHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(pending.nextHash)
    )
      throw skillWriteError(
        'recovery-required',
        'The interrupted update belongs to another source. Restore the installed copy and try again.',
      );
  }
  // A crash before journal publication can leave only the reserved stage file.
  // It carries no authority and can be discarded before a freshly reviewed write.
  abort?.beforeCommit?.();
  await fsp.rm(stage, { force: true });

  let renamed = false;
  let receiptRollback: (() => Promise<void>) | undefined;
  try {
    const mode = (await fsp.stat(file)).mode & 0o777;
    await stageReplacementBytes(stage, detail.rawSkill, mode);
    await writeFileAtomically(
      journal,
      JSON.stringify({
        version: 1,
        remoteId: detail.id,
        previousHash: oldHash,
        nextHash,
      }),
      { mode: 0o600, durable: true },
    );
    if (!(await getSharedSkillInstallIds(detail.id, true)).has(skillId))
      throw skillWriteError(
        'review-required',
        'The installed copy changed owners. Refresh and review it again.',
      );
    await assertStoredSkillContext(skillId);
    // Reauthorization can itself await a source read. Compare the reviewed
    // revision after that read, not only before it.
    const fresh = await readSharedSkill(detail.id);
    if (fresh.id !== detail.id)
      throw skillWriteError(
        'source-conflict',
        'The shared skill identity changed. Open its link again.',
      );
    assertReviewedSource(fresh, replacement);
    await assertSkillContextSnapshot(snapshot);
    const peer = skillStorePeer();
    if (
      peer
        ? !(await peer.skillResourceContextEnabled())
        : !skillResourceContextEnabled()
    )
      throw skillWriteError(
        'replacement-unsupported',
        'Skill updates are unavailable. Review the skill again.',
      );
    // The peer's answer awaited: check the context again after it.
    if (peer) await assertSkillContextSnapshot(snapshot);
    // No await between this comparison and rename: managed writers hold the
    // mutation lock. An external editor can still race the filesystem operation;
    // atomic rename is not a filesystem compare-and-swap primitive.
    replacementFile(skillName);
    if (hashRawSkill(fs.readFileSync(file)) !== oldHash)
      throw skillWriteError(
        'local-conflict',
        'Your installed skill changed. Refresh and review your edits again.',
      );
    fs.renameSync(stage, file);
    renamed = true;
    await syncDirectory(directory);
    receiptRollback = await recordSharedSkillRead(
      fresh,
      skillId,
      undefined,
      snapshot,
    );
    await assertSkillContextSnapshot(snapshot);
  } catch (error) {
    // Restore bytes only if they are still ours. Receipt compensation uses the
    // existing snapshot-conditional rollback, never a blind previous-row write.
    try {
      if (renamed) {
        replacementFile(skillName);
        if (hashRawSkill(fs.readFileSync(file)) !== nextHash)
          throw skillWriteError(
            'recovery-required',
            'The installed copy changed during recovery. Review it again.',
          );
        await stageReplacementBytes(
          stage,
          oldBytes,
          fs.statSync(file).mode & 0o777,
        );
        replacementFile(skillName);
        if (hashRawSkill(fs.readFileSync(file)) !== nextHash)
          throw skillWriteError(
            'recovery-required',
            'The installed copy changed during recovery. Review it again.',
          );
        fs.renameSync(stage, file);
        await syncDirectory(directory);
      }
      await receiptRollback?.();
      await fsp.rm(journal, { force: true });
    } catch {
      throw skillWriteError(
        'recovery-required',
        'The update was interrupted. Refresh and review the installed copy to finish recovery.',
      );
    }
    throw error;
  } finally {
    await fsp.rm(stage, { force: true });
  }
  const result: WriteRawSkillResult = { skillId, skillName };
  // A durable replacement is successful even if later subscription bookkeeping
  // fails. Retrying with a fresh review of these bytes is safe and repairs it.
  let subscriptionComplete = true;
  if (subscribe) {
    try {
      const recorded = recordSubscription({
        kind: 'skill',
        remoteId: detail.id,
        sourceKind: 'shared',
        contentHash: nextHash,
        localId: skillId,
      });
      if (recorded) await recorded;
    } catch (error) {
      if (isOutcomeUnknownRefusal(error)) throw error;
      result.subscriptionWarning = 'subscription-update-failed';
      subscriptionComplete = false;
    }
  }
  if (subscriptionComplete)
    await fsp.rm(journal, { force: true }).catch(() => undefined);
  return result;
}

/** As main's report, a peer's never changes the caller's result. */
function peerFailureReport(
  peer: SkillStorePeerPorts,
  error: unknown,
  source: SkillInstallFailureSource,
): Promise<{ appError?: AppError }> {
  // Started inside the chain, so a synchronous throw is caught as well.
  return Promise.resolve()
    .then(() => peer.reportInstallFailure(error, source))
    .catch(() => ({}));
}

const isOutcomeUnknownRefusal = (error: unknown): boolean =>
  error instanceof Error &&
  'reason' in error &&
  error.reason === 'outcomeUnknown';

/** Main records synchronously; only a peer host's record is awaited. */
function recordSubscription(
  input: SkillSharedItemInstallRecord,
): Promise<void> | undefined {
  const peer = skillStorePeer();
  if (peer) return peer.recordSharedItemInstall(input);
  recordSharedItemInstall(input);
  return undefined;
}

async function withSubscriptionWarning(
  written: WriteRawSkillResult,
  recorded: Promise<void> | false | undefined,
): Promise<WriteRawSkillResult> {
  if (!recorded) return written;
  try {
    await recorded;
    return written;
  } catch (error) {
    if (isOutcomeUnknownRefusal(error)) throw error;
    return { ...written, subscriptionWarning: 'subscription-update-failed' };
  }
}

async function stageReplacementBytes(
  stage: string,
  bytes: string | Uint8Array,
  mode: number,
): Promise<void> {
  const handle = await fsp.open(stage, 'wx', mode);
  try {
    await handle.writeFile(bytes, 'utf8');
    await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The first readable receipted alias, in local-id order, already matching the source. */
async function currentReceiptedCopy(
  ids: ReadonlySet<string>,
  rawSkill: string,
): Promise<{ skillName: string; existingMatch: true } | undefined> {
  const desired = hashRawSkill(rawSkill);
  for (const id of Array.from(ids).sort()) {
    if (!id.startsWith(`${CUSTOM_SOURCE_ID}/`)) continue;
    const skillName = parseCustomSkillId(id);
    if (!skillName) continue;
    let file: string;
    try {
      file = replacementFile(skillName);
    } catch {
      continue;
    }
    // An interrupted replacement still needs a fresh review to reconcile.
    if (await hasPendingSkillReplacement(skillName)) continue;
    if (hashRawSkill(await fsp.readFile(file)) === desired)
      return { skillName, existingMatch: true };
  }
  return undefined;
}

async function writeSharedSkillForContext(
  sourceRemoteId: string,
  options: {
    subscribe: boolean;
    replacement?: WriteRawSkillRequest['replaceInstalled'];
    snapshot: string;
    abort?: SkillUpdateAbort;
  },
): Promise<WriteRawSkillResult> {
  const snapshot = options.snapshot;
  const detail = await readSharedSkill(sourceRemoteId);
  if (options.replacement && detail.id !== sourceRemoteId)
    throw skillWriteError(
      'source-conflict',
      'The shared skill identity changed. Open its link again.',
    );
  const rawSkill = detail.rawSkill;
  const reusableIds = await getSharedSkillInstallIds(detail.id, true);
  if (options.replacement)
    return replaceSharedSkill(
      detail,
      reusableIds,
      options.replacement,
      snapshot,
      options.subscribe,
      options.abort,
    );
  // An identical receipted copy is this install, so re-importing it (from a
  // collection or App Advisor) stays idempotent. Any other receipted copy needs
  // the reviewed replacement and never allocates another name.
  const reused =
    reusableIds.size > 0
      ? await currentReceiptedCopy(reusableIds, rawSkill)
      : undefined;
  if (reusableIds.size > 0 && reused === undefined)
    throw skillWriteError(
      'review-required',
      'This skill already has an installed copy. Refresh and review that copy before updating.',
    );
  for (let attempt = 1; ; attempt += 1) {
    const resolved =
      reused ??
      resolveAvailableCustomSkillName(detail.name, rawSkill, reusableIds);
    const skillId = `${CUSTOM_SOURCE_ID}/${resolved.skillName}`;
    await assertStoredSkillContext(skillId);
    options.abort?.beforeCommit?.();
    const rollback = await recordSharedSkillRead(detail, skillId);
    let written: { skillId: string; skillName: string } | null;
    try {
      await assertSkillContextSnapshot(snapshot);
      written = claimRawSkillWrite(resolved, rawSkill);
    } catch (error) {
      await rollback?.();
      throw error;
    }
    if (written) {
      const recorded =
        options.subscribe &&
        recordSubscription({
          kind: 'skill',
          remoteId: detail.id,
          sourceKind: 'shared',
          contentHash: detail.contentHash,
          localId: written.skillId,
        });
      return withSubscriptionWarning(written, recorded);
    }
    // Another import claimed the name while this one awaited its checks; the
    // receipt named that destination, so release it and check the next one.
    await rollback?.();
    assertNameClaimAttempts(attempt);
  }
}

const MAX_NAME_CLAIM_ATTEMPTS = 3;

function assertNameClaimAttempts(attempt: number): void {
  if (attempt >= MAX_NAME_CLAIM_ATTEMPTS)
    throw new Error('Could not claim a skill name. Try again.');
}

/**
 * Write the resolved name, or report that another import claimed it first.
 *
 * The context checks between resolving a name and writing it await, so a
 * concurrent import can take the name in the meantime. The atomic claim is
 * an exclusive create of `SKILL.md`, the file the name resolver keys on: it
 * fails with `EEXIST` only when a skill really landed there, rather than
 * silently re-resolving to a suffixed name the caller never context-checked.
 * A directory without a `SKILL.md` is still free, as it always was. An
 * identical existing copy needs no write at all.
 */
/**
 * Creates a raw-written skill's folder, never reusing one: an existing
 * folder may be a claim a restore is filling. Null on EEXIST, so the caller
 * resolves the next suffix.
 */
function createRawSkillFolder(skillName: string): string | null {
  const targetDir = validateSkillPath(CUSTOM_SOURCE_ID, skillName);
  if (!targetDir) throw new Error('Invalid skill name.');
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  try {
    fs.mkdirSync(targetDir);
  } catch (error) {
    if (hasFileSystemErrorCode(error, 'EEXIST')) return null;
    throw error;
  }
  return targetDir;
}

function claimRawSkillWrite(
  resolved: { skillName: string; existingMatch: boolean },
  rawSkill: string,
): { skillId: string; skillName: string } | null {
  ensureCustomSourceMetadata();
  const skillId = `${CUSTOM_SOURCE_ID}/${resolved.skillName}`;
  if (resolved.existingMatch) return { skillId, skillName: resolved.skillName };
  const targetDir = createRawSkillFolder(resolved.skillName);
  if (!targetDir) return null;
  const skillMdPath = path.join(targetDir, 'SKILL.md');
  let fd: number | undefined;
  let failure: { error: unknown } | undefined;
  try {
    fd = fs.openSync(skillMdPath, 'wx');
    fs.writeFileSync(fd, rawSkill, 'utf-8');
  } catch (error) {
    if (fd === undefined && hasFileSystemErrorCode(error, 'EEXIST'))
      return null;
    failure = { error };
  }
  if (fd !== undefined) {
    try {
      fs.closeSync(fd);
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) {
    // Neither a failed open, write nor close may leave a claimed skill
    // behind, especially after the owned-source receipt is rolled back. The
    // folder is this write's own, so it goes too, and a retry keeps the name.
    fs.rmSync(targetDir, { recursive: true, force: true });
    throw failure.error;
  }
  return { skillId, skillName: resolved.skillName };
}

/** Canonical share UUID, as the share deep-link handler requires. */
const PUBLIC_SHARE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A Marketplace or share-link skill is a public share. It has no owning team
 * or organization, so there is no shared source to receipt; main verifies the
 * origin itself by re-reading the share and writes the published bytes as
 * personal content, the same way the packaged-files installer treats a public
 * share. Caller bytes are never written on this path.
 */
async function writePublicShareSkillForContext(
  origin: PublicShareSkillOrigin,
  abort?: SkillUpdateAbort,
): Promise<WriteRawSkillResult> {
  // Renderer-supplied; the id reaches a request path, so it is checked here
  // the same way the share deep-link handler checks its external id. Catalog
  // and link ids are already lowercase; any other spelling is normalized.
  const externalId = origin.externalId.toLowerCase();
  if (!PUBLIC_SHARE_ID_PATTERN.test(externalId))
    throw new Error('Invalid share id.');
  // Taken before the network read so a context switch during the read is
  // caught by the check before the write.
  const collectionId = origin.collection?.externalId.toLowerCase();
  if (collectionId !== undefined && !PUBLIC_SHARE_ID_PATTERN.test(collectionId))
    throw new Error('Invalid share id.');
  const snapshot = await skillContextSnapshot();
  let published: { name: string; rawSkill: string };
  if (origin.collection && collectionId !== undefined) {
    // A Public collection pins its custom skills inside its own snapshot; they
    // have no standalone share. Re-read that snapshot and take the bytes the
    // recipient reviewed from it.
    const peer = skillStorePeer();
    const collection: PublicCollectionMembers = peer
      ? await peer.getPublicCollectionShareSnapshot(collectionId, externalId)
      : await getPublicCollectionShareSnapshot(collectionId);
    const pinned = collection.customSkills.find(
      (skill) => skill.id.toLowerCase() === externalId,
    );
    if (
      collection.contentHash !== origin.collection.contentHash ||
      pinned?.contentHash !== origin.contentHash
    )
      throw new Error('The shared collection changed. Open the link again.');
    published = pinned;
  } else {
    const peer = skillStorePeer();
    const share: PublicSkillSource = peer
      ? await peer.getPublicSkillShareSnapshot(externalId)
      : await getPublicSkillShareSnapshot(externalId);
    // A link that resolved through the authenticated team or organization
    // fallback is owned content and must come back through the receipt path.
    if (share.scopedShare === true || share.sourceRemoteId !== undefined)
      throw new Error(
        'This skill belongs to a team or organization. Open it from there to install it.',
      );
    if (share.contentHash !== origin.contentHash)
      throw new Error(
        'The shared skill changed. Refresh and review it before installing.',
      );
    published = share;
  }
  // No receipt binds a public install, so an identical local copy is reused as
  // it is without enforcement, except one that an install receipt binds to a
  // team or organization: that copy belongs to its context (the renderer
  // cannot even see it from another), so it counts as a collision and the
  // install takes a suffix like any differing bytes would.
  const MAX_RECEIPTED_REUSE_SKIPS = 32;
  const receipted = new Set<string>();
  for (let attempt = 1; ; attempt += 1) {
    let resolved = resolveAvailableCustomSkillName(
      published.name,
      published.rawSkill,
      undefined,
      receipted,
    );
    let skillId = `${CUSTOM_SOURCE_ID}/${resolved.skillName}`;
    while (resolved.existingMatch && (await hasSkillInstallReceipt(skillId))) {
      if (receipted.size >= MAX_RECEIPTED_REUSE_SKIPS)
        throw new Error('Could not claim a skill name. Try again.');
      receipted.add(skillId);
      resolved = resolveAvailableCustomSkillName(
        published.name,
        published.rawSkill,
        undefined,
        receipted,
      );
      skillId = `${CUSTOM_SOURCE_ID}/${resolved.skillName}`;
    }
    await assertStoredSkillContext(skillId);
    await assertSkillContextSnapshot(snapshot);
    if (resolved.existingMatch && (await hasSkillInstallReceipt(skillId))) {
      if (receipted.size >= MAX_RECEIPTED_REUSE_SKIPS)
        throw new Error('Could not claim a skill name. Try again.');
      receipted.add(skillId);
      assertNameClaimAttempts(attempt);
      continue;
    }
    abort?.beforeCommit?.();
    const written = claimRawSkillWrite(resolved, published.rawSkill);
    if (written) {
      // A collection's pinned skill rides on the collection's subscription.
      const recorded =
        !origin.collection &&
        recordSubscription({
          kind: 'skill',
          remoteId: externalId,
          sourceKind: 'public',
          contentHash: origin.contentHash,
          localId: written.skillId,
        });
      return withSubscriptionWarning(written, recorded);
    }
    assertNameClaimAttempts(attempt);
  }
}

export function writeRawSkill(
  input: { skillName: string; rawSkill: string },
  beforeCommit?: () => void,
): {
  skillId: string;
  skillName: string;
} {
  if (skillMutationPending())
    throw skillWriteError(
      'local-conflict',
      'Another skill change is in progress. Try again.',
    );
  for (let attempt = 1; ; attempt += 1) {
    const resolved = resolveAvailableCustomSkillName(
      input.skillName,
      input.rawSkill,
    );
    beforeCommit?.();
    const written = claimRawSkillWrite(resolved, input.rawSkill);
    if (written) return written;
    assertNameClaimAttempts(attempt);
  }
}

/**
 * A caller's abort for a skill update or check (CAN-9910 D2e): checked
 * between network steps and before the swap. `beforeCommit` runs once the
 * swap is certain; past it the update finishes.
 */
export interface SkillUpdateAbort {
  readonly signal?: AbortSignal;
  readonly beforeCommit?: () => void;
}

const UPDATE_CANCELLED = 'The skill update was cancelled.';

export async function updateSkill(
  sourceId: string,
  skillName: string,
  abort: SkillUpdateAbort = {},
): Promise<IPCResultWithAppError<void>> {
  if (isBuiltinSourceId(sourceId)) {
    return { success: false, error: 'Built-in skills cannot be updated.' };
  }
  if (abort.signal?.aborted) return { success: false, error: UPDATE_CANCELLED };
  return runSkillMutation(() =>
    updateSkillUnlocked(sourceId, skillName, abort),
  );
}

async function updateSkillUnlocked(
  sourceId: string,
  skillName: string,
  abort: SkillUpdateAbort,
): Promise<IPCResultWithAppError<void>> {
  const { signal } = abort;
  let committed = false;
  try {
    signal?.throwIfAborted();
    await assertStoredSkillContext(`${sourceId}/${skillName}`);
    signal?.throwIfAborted();
    const lockRead = await readCommittedLockStatus();
    signal?.throwIfAborted();
    if (lockRead.status === 'refused') throw lockRead.error;
    const readErr = unreadableLockError(lockRead);
    if (readErr) return { success: false, error: readErr };
    const lock = lockEntriesOf(lockRead);
    const lockKey = getLockKey(sourceId, skillName);
    const entry = lock.skills[lockKey];
    if (!entry) {
      return { success: false, error: `Skill "${skillName}" not found.` };
    }

    const parsed = parseGitHubSource(entry.source);
    if (!parsed) {
      return { success: false, error: 'Invalid source in lock file.' };
    }

    const { owner, repo } = parsed;
    const token = await getGitHubToken();
    signal?.throwIfAborted();
    const { tree, resolvedBranch } = await fetchGitHubTree(
      owner,
      repo,
      token,
      undefined,
      signal,
    );
    signal?.throwIfAborted();

    // Re-discover skills to find this specific one
    const { skills } = await discoverSkillsFromGitHub(
      owner,
      repo,
      resolvedBranch,
      undefined,
      signal,
    );
    signal?.throwIfAborted();
    const skill = skills.find((s) => sanitizeName(s.name) === skillName);
    if (!skill) {
      return {
        success: false,
        error: `Skill "${skillName}" no longer found in source.`,
      };
    }

    const sourceDir = getSourceDir(sourceId);

    // installSkill stages the download and swaps it in, so a failure keeps the old copy.
    if (!validateSkillPath(sourceId, skillName)) {
      return { success: false, error: 'Invalid skill path.' };
    }
    // A refused lock fails the update before any file is swapped.
    assertLockWritable();

    await installSkill(
      owner,
      repo,
      resolvedBranch,
      skill,
      tree,
      sourceDir,
      token,
      {
        signal,
        beforeCommit: () => {
          committed = true;
          abort.beforeCommit?.();
        },
      },
    );

    // Update lock entry. Past the swap, so the hash read takes no signal: a
    // committed update finishes.
    const hash = await fetchSkillFolderHash(
      owner,
      repo,
      skill.sourcePath,
      resolvedBranch,
    );

    addLockEntry(sourceId, skillName, {
      ...entry,
      skillPath: skill.sourcePath,
      skillFolderHash: hash || '',
      updatedAt: new Date().toISOString(),
    });
    setSkillUpdateStatus(sourceId, skillName, false);

    return { success: true, data: undefined };
  } catch (error) {
    // Nothing was swapped in: not an install failure.
    if (signal?.aborted && !committed)
      return { success: false, error: UPDATE_CANCELLED };
    const message = error instanceof Error ? error.message : String(error);
    const peer = skillStorePeer();
    return {
      success: false,
      error: message,
      ...(peer
        ? await peerFailureReport(peer, error, 'skill.update')
        : reportInstallFailure(error, 'skill.update')),
    };
  }
}

function unreadableLockError(read: SkillLockRead): string | null {
  if (read.status === 'refused') return read.error.message;
  return read.status === 'damaged'
    ? 'Installed skills lock could not be read.'
    : null;
}

export async function checkUpdates(
  progress?: SkillUpdateProgressReporter,
  abort: SkillUpdateAbort = {},
): Promise<IPCResult<Record<string, boolean>>> {
  const { signal } = abort;
  try {
    // Before the lock read, which can migrate a legacy lock (CAN-9910 D2e).
    signal?.throwIfAborted();
    progress?.({
      operation: 'check-updates',
      status: 'running',
      message: 'Checking installed skills for updates...',
    });
    const lockRead = await readCommittedLockStatus();
    signal?.throwIfAborted();
    const readErr = unreadableLockError(lockRead);
    if (readErr) throw new Error(readErr);
    const lock = lockEntriesOf(lockRead);
    const result: Record<string, boolean> = {};

    for (const [key, entry] of Object.entries(lock.skills)) {
      signal?.throwIfAborted();
      const { skillName } = parseLockKey(key);
      result[key] = await checkForUpdate(skillName, entry, signal);
    }
    // An aborted check records no status (CAN-9910 D2e).
    signal?.throwIfAborted();

    await skillLockMigrationSettled();
    signal?.throwIfAborted();
    const latestRead = readSettledLockStatusSync();
    const latestErr = unreadableLockError(latestRead);
    if (latestErr) throw new Error(latestErr);
    const latestLock = lockEntriesOf(latestRead);
    const cachedStatus = readSkillUpdateStatus();
    const mergedResult: Record<string, boolean> = {};
    for (const [key, latestEntry] of Object.entries(latestLock.skills)) {
      const checkedEntry = lock.skills[key];
      if (
        checkedEntry &&
        checkedEntry.skillFolderHash === latestEntry.skillFolderHash &&
        key in result
      ) {
        mergedResult[key] = result[key];
      } else if (key in cachedStatus) {
        mergedResult[key] = cachedStatus[key];
      }
    }

    abort.beforeCommit?.();
    writeSkillUpdateStatus(mergedResult);
    progress?.({
      operation: 'check-updates',
      status: 'complete',
      message: 'Skill update check complete.',
      updateMap: mergedResult,
    });

    return { success: true, data: mergedResult };
  } catch (error) {
    const message = signal?.aborted
      ? 'The skill update check was cancelled.'
      : error instanceof Error
        ? error.message
        : String(error);
    progress?.({
      operation: 'check-updates',
      status: 'error',
      message,
    });
    return { success: false, error: message };
  }
}

export function readSkillContent(
  sourceId: string,
  skillName: string,
): IPCResult<SkillContentResponse> {
  try {
    // Handle built-in skills: read from bundled resources
    if (isBuiltinSourceId(sourceId)) {
      const builtinMdPath = path.join(
        getBundledSkillDir(skillName),
        'SKILL.md',
      );
      if (!fs.existsSync(builtinMdPath)) {
        return {
          success: false,
          error: `Built-in skill "${skillName}" not found.`,
        };
      }
      const raw = fs.readFileSync(builtinMdPath, 'utf-8');
      const parsed = parseFrontmatterAndBody(raw);
      return { success: true, data: parsed };
    }

    const validatedDir = validateSkillPath(sourceId, skillName);
    if (!validatedDir) {
      return { success: false, error: 'Invalid skill path.' };
    }
    const skillMdPath = path.join(validatedDir, 'SKILL.md');
    if (!fs.existsSync(skillMdPath)) {
      return {
        success: false,
        error: `SKILL.md not found for "${skillName}".`,
      };
    }

    const raw = fs.readFileSync(skillMdPath, 'utf-8');
    const parsed = parseFrontmatterAndBody(raw);
    return { success: true, data: parsed };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: message };
  }
}

const MAX_SKILL_FILES_LISTED = 500;
const MAX_SKILL_ENTRIES_VISITED = 2_000;
const MAX_SKILL_FILE_READ_BYTES = 512 * 1024;

export async function listSkillFiles(
  sourceId: string,
  skillName: string,
): Promise<IPCResult<SkillFilesResponse>> {
  try {
    await assertStoredSkillContext(`${sourceId}/${skillName}`);
    const resolvedSkillDir = await resolveCanonicalSkillDirForRead(
      sourceId,
      skillName,
    );
    if (resolvedSkillDir.status === 'invalid') {
      return { success: false, error: 'Invalid skill path.' };
    }
    if (resolvedSkillDir.status === 'missing') {
      return { success: false, error: `Skill "${skillName}" not found.` };
    }
    const skillDir = resolvedSkillDir.path;

    const supportingFiles = await collectSkillFilesBounded(
      skillDir,
      MAX_SKILL_FILES_LISTED,
      MAX_SKILL_ENTRIES_VISITED,
    );
    let hasSkillFile = false;
    try {
      const mainFileStats = await fsp.lstat(path.join(skillDir, 'SKILL.md'));
      hasSkillFile = mainFileStats.isFile() && !mainFileStats.isSymbolicLink();
    } catch (error) {
      if (!hasFileSystemErrorCode(error, 'ENOENT')) throw error;
    }
    const files = hasSkillFile
      ? ['SKILL.md', ...supportingFiles.files]
      : supportingFiles.files;
    return {
      success: true,
      data: { files, truncated: supportingFiles.truncated },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: message };
  }
}

export async function readSkillFile(
  sourceId: string,
  skillName: string,
  filePath: string,
): Promise<IPCResult<SkillFileContentResponse>> {
  try {
    await assertStoredSkillContext(`${sourceId}/${skillName}`);
    const lexicalSkillDir = resolveSkillDirForRead(sourceId, skillName);
    if (!lexicalSkillDir) {
      return { success: false, error: 'Invalid skill path.' };
    }
    if (!resolveSkillFilePath(lexicalSkillDir, filePath, 'local-read')) {
      return { success: false, error: 'Invalid file path.' };
    }
    const resolvedSkillDir = await resolveCanonicalSkillDirForRead(
      sourceId,
      skillName,
    );
    if (resolvedSkillDir.status === 'invalid') {
      return { success: false, error: 'Invalid skill path.' };
    }
    if (resolvedSkillDir.status === 'missing') {
      return { success: false, error: `File "${filePath}" not found.` };
    }
    const skillDir = resolvedSkillDir.path;
    const resolved = await resolveSkillFileForRead(skillDir, filePath);
    if (resolved.status === 'invalid') {
      return { success: false, error: 'Invalid file path.' };
    }
    if (resolved.status === 'missing') {
      return { success: false, error: `File "${filePath}" not found.` };
    }

    const handle = await fsp.open(resolved.path, 'r');
    let buffer: Buffer;
    let truncated: boolean;
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) {
        return { success: false, error: `File "${filePath}" not found.` };
      }
      const bytesToRead = Math.min(stats.size, MAX_SKILL_FILE_READ_BYTES);
      buffer = Buffer.alloc(bytesToRead);
      let offset = 0;
      while (offset < bytesToRead) {
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          bytesToRead - offset,
          offset,
        );
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      buffer = buffer.subarray(0, offset);
      truncated = stats.size > offset;
    } finally {
      await handle.close();
    }

    if (buffer.subarray(0, 8192).includes(0)) {
      return {
        success: true,
        data: { content: '', truncated, binary: true },
      };
    }

    let content: string;
    try {
      const decoder = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      });
      content = decoder.decode(buffer, { stream: truncated });
    } catch {
      return {
        success: true,
        data: { content: '', truncated, binary: true },
      };
    }
    return { success: true, data: { content, truncated, binary: false } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: message };
  }
}
