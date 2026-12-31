import { constants, type BigIntStats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readlink,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, sep } from 'node:path';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { SqliteStoreError } from './errors';
import {
  decodeFilesystemPath,
  isLosslessAbsolutePath,
  losslessRealpath,
} from './path-identity';
import { refuseUnsupportedPlatform } from './platform-gate';

const DIRECTORY = 0o040000;
const LINK = 0o120000;
const STICKY = 0o1000;
const GROUP_OR_OTHER_WRITE = 0o022;
const OWNER_WRITE = 0o200;
const OWNER_SEARCH = 0o100;
const OWNER_WRITE_AND_SEARCH = OWNER_WRITE | OWNER_SEARCH;
const MAX_LINK_HOPS = 40;
export const SQLITE_STORE_FOLDER_MODE = 0o700;

export type VerifyDarwinDirectoryAcl = (
  handle: FileHandle,
  observed: BigIntStats,
) => Promise<boolean>;

interface DirectoryAclEntry {
  readonly handle: FileHandle;
  readonly observed: BigIntStats;
}

type VerifyDarwinDirectoryAcls = (
  entries: readonly DirectoryAclEntry[],
) => Promise<boolean>;

interface EntryFacts {
  readonly type: number;
  readonly permissions: number;
  readonly uid: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
}

interface FolderPlan {
  readonly configuredRoot: string;
  readonly requestedFolder: string;
  readonly existing: readonly CheckedFolder[];
  readonly missing: readonly string[];
}

const checkedMint = Symbol('checked root and folder mint');

export class CheckedFolder {
  readonly #entry: EntryFacts;
  readonly #holder: CheckedFolder | undefined;
  readonly #platform: PlatformOperatingSystem;
  readonly #verifyAcl: VerifyDarwinDirectoryAcl | undefined;
  readonly #verifyAcls: VerifyDarwinDirectoryAcls | undefined;

  private constructor(
    token: typeof checkedMint,
    public readonly path: string,
    holder: CheckedFolder | undefined,
    entry: EntryFacts,
    platform: PlatformOperatingSystem,
    verifyAcl: VerifyDarwinDirectoryAcl | undefined,
    verifyAcls: VerifyDarwinDirectoryAcls | undefined,
  ) {
    if (token !== checkedMint) throw folderNotTrusted();
    this.#entry = Object.freeze({ ...entry });
    this.#holder = holder;
    this.#platform = platform;
    this.#verifyAcl = verifyAcl;
    this.#verifyAcls = verifyAcls;
    Object.freeze(this);
  }

  public static mint(
    token: typeof checkedMint,
    path: string,
    parent: CheckedFolder | undefined,
    entry: EntryFacts,
    platform: PlatformOperatingSystem,
    verifyAcl: VerifyDarwinDirectoryAcl | undefined,
    verifyAcls: VerifyDarwinDirectoryAcls | undefined,
  ): CheckedFolder {
    return new CheckedFolder(
      token,
      path,
      parent,
      entry,
      platform,
      verifyAcl,
      verifyAcls,
    );
  }

  public static isMinted(value: unknown): value is CheckedFolder {
    return typeof value === 'object' && value !== null && #entry in value;
  }

  public static holder(
    token: typeof checkedMint,
    folder: CheckedFolder,
  ): CheckedFolder | undefined {
    if (token !== checkedMint || !CheckedFolder.isMinted(folder)) {
      throw folderNotTrusted();
    }
    return folder.#holder;
  }

  public static platformOf(
    token: typeof checkedMint,
    folder: CheckedFolder,
  ): PlatformOperatingSystem {
    if (token !== checkedMint || !CheckedFolder.isMinted(folder)) {
      throw folderNotTrusted();
    }
    return folder.#platform;
  }

  public static aclVerifier(
    token: typeof checkedMint,
    folder: CheckedFolder,
  ): VerifyDarwinDirectoryAcl | undefined {
    if (token !== checkedMint || !CheckedFolder.isMinted(folder)) {
      throw folderNotTrusted();
    }
    return folder.#verifyAcl;
  }

  public static aclBatchVerifier(
    token: typeof checkedMint,
    folder: CheckedFolder,
  ): VerifyDarwinDirectoryAcls | undefined {
    if (token !== checkedMint || !CheckedFolder.isMinted(folder)) {
      throw folderNotTrusted();
    }
    return folder.#verifyAcls;
  }

  public static matches(
    folder: CheckedFolder,
    observed: EntryFacts | undefined,
  ): boolean {
    return (
      CheckedFolder.isMinted(folder) &&
      observed !== undefined &&
      sameDirectory(folder.#entry, observed)
    );
  }

  public get permissions(): number {
    return this.#entry.permissions;
  }

  public get dev(): bigint {
    return this.#entry.dev;
  }

  public get ino(): bigint {
    return this.#entry.ino;
  }

  public get identity(): string {
    return `${String(this.dev)}:${String(this.ino)}`;
  }
}

export class CheckedRoot {
  readonly #plan: FolderPlan;

  private constructor(
    token: typeof checkedMint,
    public readonly folder: CheckedFolder,
    public readonly parent: CheckedFolder,
    plan: FolderPlan,
  ) {
    if (token !== checkedMint) throw folderNotTrusted();
    this.#plan = Object.freeze({
      ...plan,
      existing: Object.freeze([...plan.existing]),
      missing: Object.freeze([...plan.missing]),
    });
    Object.freeze(this);
  }

  public static mint(
    token: typeof checkedMint,
    folder: CheckedFolder,
    parent: CheckedFolder,
    plan: FolderPlan,
  ): CheckedRoot {
    return new CheckedRoot(token, folder, parent, plan);
  }

  public static isMinted(value: unknown): value is CheckedRoot {
    return typeof value === 'object' && value !== null && #plan in value;
  }

  public static planFor(
    root: CheckedRoot,
    configuredRoot: string,
    requestedFolder: string,
  ): FolderPlan {
    if (
      !CheckedRoot.isMinted(root) ||
      root.#plan.configuredRoot !== configuredRoot ||
      root.#plan.requestedFolder !== requestedFolder
    ) {
      throw folderNotTrusted();
    }
    return root.#plan;
  }

  public static matchesRequestedFolder(
    root: CheckedRoot,
    chain: readonly CheckedFolder[],
  ): boolean {
    if (!CheckedRoot.isMinted(root)) return false;
    const { existing, missing } = root.#plan;
    if (chain.length !== existing.length + missing.length) return false;
    for (let index = 0; index < existing.length; index += 1) {
      if (chain[index] !== existing[index]) return false;
    }
    let expectedPath = existing[existing.length - 1]?.path;
    if (expectedPath === undefined) return false;
    for (let index = 0; index < missing.length; index += 1) {
      const name = missing[index];
      const folder = chain[existing.length + index];
      if (name === undefined || folder === undefined) return false;
      expectedPath = join(expectedPath, name);
      if (folder.path !== expectedPath) return false;
    }
    return true;
  }

  public get path(): string {
    return this.folder.path;
  }
}

export type CheckedDurability = Map<string, string>;

export function folderNotTrusted(): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
    step: 'folder_not_trusted',
  });
}

function directoryAclNotVerified(): SqliteStoreError {
  return new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
    step: 'directory_acl',
  });
}

function pathEscaped(): SqliteStoreError {
  return new SqliteStoreError('INVALID_REQUEST', undefined, { step: 'path' });
}

function processUid(): bigint | undefined {
  return typeof process.getuid === 'function'
    ? BigInt(process.getuid())
    : undefined;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function entryFacts(stats: BigIntStats): EntryFacts {
  const mode = Number(stats.mode);
  return {
    type: mode & 0o170000,
    permissions: mode & 0o7777,
    uid: stats.uid,
    dev: stats.dev,
    ino: stats.ino,
  };
}

async function facts(path: string): Promise<EntryFacts | undefined> {
  try {
    return entryFacts(await lstat(path, { bigint: true }));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

function sameDirectory(expected: EntryFacts, observed: EntryFacts): boolean {
  return (
    observed.type === DIRECTORY &&
    observed.dev === expected.dev &&
    observed.ino === expected.ino &&
    observed.uid === expected.uid &&
    observed.permissions === expected.permissions
  );
}

async function requireTrustedDirectoryAcl(
  path: string,
  expected: EntryFacts,
  verifyAcl: VerifyDarwinDirectoryAcl | undefined,
): Promise<void> {
  if (verifyAcl === undefined) return;
  const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY } = constants;
  try {
    const handle = await open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    try {
      const observed = await handle.stat({ bigint: true });
      if (
        sameDirectory(expected, entryFacts(observed)) &&
        (await verifyAcl(handle, observed)) === true
      ) {
        const confirmed = await facts(path);
        if (confirmed !== undefined && sameDirectory(expected, confirmed)) {
          return;
        }
      }
    } finally {
      await handle.close();
    }
  } catch {
    throw directoryAclNotVerified();
  }
  throw directoryAclNotVerified();
}

async function verifyCheckedDirectoryAcls(
  ancestors: readonly CheckedFolder[],
  verifyAcls: VerifyDarwinDirectoryAcls,
): Promise<boolean> {
  const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY } = constants;
  const handles: FileHandle[] = [];
  const entries: DirectoryAclEntry[] = [];
  let matches = true;
  let closeFailed = false;
  try {
    if (!O_DIRECTORY || !O_NOFOLLOW) throw directoryAclNotVerified();
    for (const folder of ancestors) {
      const expected = await facts(folder.path);
      if (expected === undefined || !CheckedFolder.matches(folder, expected)) {
        matches = false;
        break;
      }
      try {
        const handle = await open(
          folder.path,
          O_RDONLY | O_DIRECTORY | O_NOFOLLOW,
        );
        handles.push(handle);
        const observed = await handle.stat({ bigint: true });
        if (!sameDirectory(expected, entryFacts(observed))) {
          throw directoryAclNotVerified();
        }
        entries.push({ handle, observed });
      } catch {
        throw directoryAclNotVerified();
      }
    }
    if (matches) {
      try {
        if ((await verifyAcls(entries)) !== true)
          throw directoryAclNotVerified();
        for (const folder of ancestors) {
          if (!CheckedFolder.matches(folder, await facts(folder.path))) {
            throw directoryAclNotVerified();
          }
        }
      } catch {
        throw directoryAclNotVerified();
      }
    }
  } finally {
    const closed = await Promise.allSettled(
      handles.map(async (handle) => {
        await handle.close();
      }),
    );
    closeFailed = closed.some((result) => result.status === 'rejected');
  }
  if (closeFailed) throw directoryAclNotVerified();
  return matches;
}

function noSharedWrite(entry: EntryFacts): boolean {
  return (entry.permissions & GROUP_OR_OTHER_WRITE) === 0;
}

function trustedAncestor(entry: EntryFacts, uid: bigint): boolean {
  return (
    entry.type === DIRECTORY &&
    (entry.uid === uid || entry.uid === 0n) &&
    noSharedWrite(entry)
  );
}

function holderTrusts(
  entry: EntryFacts,
  holder: EntryFacts,
  uid: bigint,
): boolean {
  if (trustedAncestor(holder, uid)) {
    return entry.type !== LINK || entry.uid === uid || entry.uid === 0n;
  }
  return (
    holder.type === DIRECTORY &&
    holder.uid === 0n &&
    (holder.permissions & STICKY) !== 0 &&
    entry.uid === uid &&
    (entry.type === LINK || noSharedWrite(entry))
  );
}

interface WalkedFolder {
  readonly path: string;
  readonly entry: EntryFacts;
}

async function walkConfiguredRoot(
  configuredRoot: string,
  uid: bigint,
  verifyAcl: VerifyDarwinDirectoryAcl | undefined,
): Promise<readonly WalkedFolder[]> {
  const volume = parse(configuredRoot).root;
  const volumeEntry = await facts(volume);
  if (volumeEntry === undefined || !trustedAncestor(volumeEntry, uid)) {
    throw folderNotTrusted();
  }
  await requireTrustedDirectoryAcl(volume, volumeEntry, verifyAcl);
  const volumeFolder = { path: volume, entry: volumeEntry };
  const walked = [volumeFolder];
  const names = configuredRoot.slice(volume.length).split(sep).filter(Boolean);
  const pending = names
    .map((name, index) => ({ name, anchor: index === names.length - 1 }))
    .reverse();
  let hops = 0;
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const holder = walked[walked.length - 1];
    if (holder === undefined) throw folderNotTrusted();
    if (next.name === '.') continue;
    if (next.name === '..') {
      if (walked.length > 1) walked.pop();
      continue;
    }
    const path = join(holder.path, next.name);
    const entry = await facts(path);
    if (entry === undefined || !holderTrusts(entry, holder.entry, uid)) {
      throw folderNotTrusted();
    }
    if (entry.type === DIRECTORY) {
      await requireTrustedDirectoryAcl(path, entry, verifyAcl);
      walked.push({ path, entry });
      continue;
    }
    if (entry.type !== LINK || next.anchor || ++hops > MAX_LINK_HOPS) {
      throw folderNotTrusted();
    }
    const bytes = await readlink(path, { encoding: 'buffer' }).catch(
      (): never => {
        throw folderNotTrusted();
      },
    );
    const target = decodeFilesystemPath(bytes);
    if (target.length === 0) throw folderNotTrusted();
    if (target.startsWith(sep)) walked.length = 1;
    const parts = target.split(sep).filter(Boolean);
    for (const name of parts.reverse()) pending.push({ name, anchor: false });
  }
  return walked;
}

async function canonicalDirectoryPath(path: string): Promise<string> {
  try {
    return await losslessRealpath(path);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') throw folderNotTrusted();
    throw error;
  }
}

async function canonicalAnchor(
  walked: readonly WalkedFolder[],
  uid: bigint,
  platform: PlatformOperatingSystem,
  verifyAcl: VerifyDarwinDirectoryAcl | undefined,
  verifyAcls: VerifyDarwinDirectoryAcls | undefined,
): Promise<CheckedFolder> {
  const anchor = walked[walked.length - 1];
  if (
    anchor === undefined ||
    anchor.entry.uid !== uid ||
    !noSharedWrite(anchor.entry)
  ) {
    throw folderNotTrusted();
  }
  const canonical = await canonicalDirectoryPath(anchor.path);
  const volume = parse(canonical).root;
  const names = canonical.slice(volume.length).split(sep).filter(Boolean);
  if (names.length + 1 !== walked.length) throw folderNotTrusted();
  let path = volume;
  let parent: CheckedFolder | undefined;
  for (const [index, expected] of walked.entries()) {
    const observed = await facts(path);
    if (observed === undefined || !sameDirectory(expected.entry, observed)) {
      throw folderNotTrusted();
    }
    parent = CheckedFolder.mint(
      checkedMint,
      path,
      parent,
      observed,
      platform,
      verifyAcl,
      verifyAcls,
    );
    const name = names[index];
    if (name !== undefined) path = join(path, name);
  }
  if (parent === undefined || parent.path !== canonical) {
    throw folderNotTrusted();
  }
  return parent;
}

async function checkedChild(
  holder: CheckedFolder,
  name: string,
  uid: bigint,
): Promise<CheckedFolder | undefined> {
  const path = join(holder.path, name);
  const entry = await facts(path);
  if (entry === undefined) return undefined;
  if (entry.type !== DIRECTORY || entry.uid !== uid || !noSharedWrite(entry)) {
    throw folderNotTrusted();
  }
  const canonical = await canonicalDirectoryPath(path);
  if (dirname(canonical) !== holder.path) throw folderNotTrusted();
  const observed = await facts(canonical);
  if (observed === undefined || !sameDirectory(entry, observed)) {
    throw folderNotTrusted();
  }
  const verifyAcl = CheckedFolder.aclVerifier(checkedMint, holder);
  await requireTrustedDirectoryAcl(canonical, observed, verifyAcl);
  return CheckedFolder.mint(
    checkedMint,
    canonical,
    holder,
    observed,
    CheckedFolder.platformOf(checkedMint, holder),
    verifyAcl,
    CheckedFolder.aclBatchVerifier(checkedMint, holder),
  );
}

export async function checkStoreRoot(
  dataRoot: string,
  folder: string,
  platform: PlatformOperatingSystem | undefined,
  verifyDarwinAcl?: VerifyDarwinDirectoryAcl,
  verifyDarwinDirectoryAcls?: VerifyDarwinDirectoryAcls,
): Promise<CheckedRoot> {
  refuseUnsupportedPlatform(platform);
  const supportedPlatform: PlatformOperatingSystem =
    platform === 'darwin' ? 'darwin' : 'linux';
  if (supportedPlatform === 'darwin' && verifyDarwinAcl === undefined) {
    throw directoryAclNotVerified();
  }
  const verifyAcl =
    supportedPlatform === 'darwin' ? verifyDarwinAcl : undefined;
  const verifyAcls =
    supportedPlatform === 'darwin' ? verifyDarwinDirectoryAcls : undefined;
  const uid = processUid();
  if (uid === undefined || !isLosslessAbsolutePath(dataRoot)) {
    throw folderNotTrusted();
  }
  if (!isLosslessAbsolutePath(folder)) throw pathEscaped();
  const rest = relative(dataRoot, folder);
  if (isAbsolute(rest) || rest === '..' || rest.startsWith(`..${sep}`)) {
    throw pathEscaped();
  }
  const names = rest === '' ? [] : rest.split(sep);
  const anchor = await canonicalAnchor(
    await walkConfiguredRoot(dataRoot, uid, verifyAcl),
    uid,
    supportedPlatform,
    verifyAcl,
    verifyAcls,
  );
  const parent = CheckedFolder.holder(checkedMint, anchor);
  if (parent === undefined) throw folderNotTrusted();
  const existing = [anchor];
  let holder = anchor;
  for (const name of names) {
    const child = await checkedChild(holder, name, uid);
    if (child === undefined) break;
    existing.push(child);
    holder = child;
  }
  if (!(await isSameCheckedFolder(holder))) throw folderNotTrusted();
  const configured = await stat(dataRoot, { bigint: true }).catch((): never => {
    throw folderNotTrusted();
  });
  if (!matchesCheckedFolderStats(anchor, configured)) throw folderNotTrusted();
  if (
    existing.length === names.length + 1 &&
    (holder.permissions & OWNER_WRITE_AND_SEARCH) !== OWNER_WRITE_AND_SEARCH
  ) {
    throw folderNotTrusted();
  }
  return CheckedRoot.mint(checkedMint, anchor, parent, {
    configuredRoot: dataRoot,
    requestedFolder: folder,
    existing,
    missing: names.slice(existing.length - 1),
  });
}

export async function resolveExistingCheckedChain(
  root: CheckedRoot,
  dataRoot: string,
  folder: string,
): Promise<{
  readonly chain: readonly CheckedFolder[];
  readonly complete: boolean;
}> {
  const plan = CheckedRoot.planFor(root, dataRoot, folder);
  const uid = processUid();
  if (uid === undefined) throw folderNotTrusted();
  const chain = [...plan.existing];
  await requireSameCheckedChain(root, chain);
  if (plan.missing.length === 0)
    return { chain: Object.freeze(chain), complete: true };
  for (const name of plan.missing) {
    const holder = chain[chain.length - 1];
    if (holder === undefined || !(await isSameCheckedFolder(holder))) {
      throw folderNotTrusted();
    }
    const child = await checkedChild(holder, name, uid);
    if (child === undefined)
      return { chain: Object.freeze(chain), complete: false };
    if (child.path !== join(holder.path, name)) throw folderNotTrusted();
    chain.push(child);
  }
  const databaseFolder = chain[chain.length - 1];
  if (
    databaseFolder === undefined ||
    (databaseFolder.permissions & OWNER_WRITE_AND_SEARCH) !==
      OWNER_WRITE_AND_SEARCH
  ) {
    throw folderNotTrusted();
  }
  await requireSameCheckedChain(root, chain);
  return { chain: Object.freeze(chain), complete: true };
}

export async function makeTrustedFolders(
  root: CheckedRoot,
  dataRoot: string,
  folder: string,
): Promise<readonly CheckedFolder[]> {
  const plan = CheckedRoot.planFor(root, dataRoot, folder);
  const uid = processUid();
  if (uid === undefined) throw folderNotTrusted();
  const chain = [...plan.existing];
  for (const name of plan.missing) {
    const holder = chain[chain.length - 1];
    if (holder === undefined || !(await isSameCheckedFolder(holder))) {
      throw folderNotTrusted();
    }
    const path = join(holder.path, name);
    try {
      await mkdir(path, { mode: SQLITE_STORE_FOLDER_MODE });
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
    if (!(await isSameCheckedFolder(holder))) throw folderNotTrusted();
    const child = await checkedChild(holder, name, uid);
    if (
      child === undefined ||
      child.path !== path ||
      child.permissions !== SQLITE_STORE_FOLDER_MODE
    ) {
      throw folderNotTrusted();
    }
    chain.push(child);
  }
  await requireSameCheckedChain(root, chain);
  return Object.freeze(chain);
}

export function matchesCheckedFolderStats(
  folder: CheckedFolder,
  stats: BigIntStats,
): boolean {
  return CheckedFolder.matches(folder, entryFacts(stats));
}

export async function isSameCheckedFolder(
  folder: CheckedFolder,
): Promise<boolean> {
  if (!CheckedFolder.isMinted(folder)) return false;
  const ancestors: CheckedFolder[] = [];
  for (
    let current: CheckedFolder | undefined = folder;
    current !== undefined;
    current = CheckedFolder.holder(checkedMint, current)
  ) {
    ancestors.push(current);
  }
  ancestors.reverse();
  const verifyAcls = CheckedFolder.aclBatchVerifier(checkedMint, folder);
  if (verifyAcls !== undefined) {
    return verifyCheckedDirectoryAcls(ancestors, verifyAcls);
  }
  for (const current of ancestors) {
    const observed = await facts(current.path);
    if (observed === undefined || !CheckedFolder.matches(current, observed)) {
      return false;
    }
    await requireTrustedDirectoryAcl(
      current.path,
      observed,
      CheckedFolder.aclVerifier(checkedMint, current),
    );
  }
  return true;
}

export async function requireSameCheckedChain(
  root: CheckedRoot,
  chain: readonly CheckedFolder[],
): Promise<void> {
  if (!CheckedRoot.isMinted(root) || chain[0] !== root.folder) {
    throw folderNotTrusted();
  }
  let holder = root.parent;
  for (const folder of chain) {
    if (CheckedFolder.holder(checkedMint, folder) !== holder) {
      throw folderNotTrusted();
    }
    holder = folder;
  }
  if (!(await isSameCheckedFolder(holder))) throw folderNotTrusted();
}

/**
 * Verifies that `chain` reaches the exact store folder requested in `root`
 * (refusing incomplete ancestor prefix chains) and that every directory in the
 * chain still matches its verified identity and ACL policy.
 */
export async function requireCompleteCheckedChain(
  root: CheckedRoot,
  chain: readonly CheckedFolder[],
): Promise<void> {
  if (!CheckedRoot.matchesRequestedFolder(root, chain)) {
    throw folderNotTrusted();
  }
  await requireSameCheckedChain(root, chain);
}

/** The flush port resolves only after sync and close both succeed. */
export async function ensureCheckedChainDurable(
  root: CheckedRoot,
  chain: readonly CheckedFolder[],
  flush: (folder: CheckedFolder) => Promise<void>,
  confirmed: CheckedDurability,
): Promise<void> {
  const entries = [...chain];
  await requireSameCheckedChain(root, entries);
  for (const folder of entries.reverse()) {
    const holder = CheckedFolder.holder(checkedMint, folder);
    if (holder === undefined || !(await isSameCheckedFolder(folder))) {
      throw folderNotTrusted();
    }
    const binding = `${holder.identity}/${folder.identity}`;
    if (confirmed.get(folder.path) === binding) continue;
    confirmed.delete(folder.path);
    await flush(holder);
    if (!(await isSameCheckedFolder(folder))) throw folderNotTrusted();
    confirmed.set(folder.path, binding);
  }
}

export async function verifyCheckedChildDirectoryAcl(
  parent: CheckedFolder,
  path: string,
  expected: BigIntStats,
): Promise<boolean> {
  if (!CheckedFolder.isMinted(parent)) return false;
  const verifyAcl = CheckedFolder.aclVerifier(checkedMint, parent);
  if (verifyAcl === undefined) {
    return CheckedFolder.platformOf(checkedMint, parent) !== 'darwin';
  }
  try {
    await requireTrustedDirectoryAcl(path, entryFacts(expected), verifyAcl);
    return true;
  } catch {
    return false;
  }
}

export function assertTrustedFileFacts(uid: bigint, mode: bigint): void {
  if (uid !== processUid() || (mode & BigInt(GROUP_OR_OTHER_WRITE)) !== 0n) {
    throw folderNotTrusted();
  }
  if ((mode & 0o077n) !== 0n) {
    throw new SqliteStoreError('STORE_UNAVAILABLE', undefined, {
      step: 'file_mode',
    });
  }
}

export function hasTrustedFileFacts(uid: bigint, mode: bigint): boolean {
  return uid === processUid() && (mode & 0o077n) === 0n;
}
