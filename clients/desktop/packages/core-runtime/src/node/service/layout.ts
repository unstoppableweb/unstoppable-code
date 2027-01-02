import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  ServiceFolders,
  ServiceInstallRecord,
  ServiceLastGoodStore,
  ServiceOs,
  ServicePlatform,
  ServiceProcesses,
  ServiceTreeUser,
} from './backend';

export const SERVICE_RECEIPT = '.service-install.json';
const VERSION_NAME = /^[0-9A-Za-z+-][0-9A-Za-z.+-]{0,63}$/;
const STAGING_PREFIX = '.staging-';
const STAGING_MARKER = '.service-staging.json';
const LINK_NAMES = ['current', 'last-good'];
const LOCK_SUFFIX = '.lock';
const RESTART_HOLD_LIMIT_MS = 10 * 60_000;

export interface ServicePathInputs {
  readonly home: string;
  readonly dataHome?: string;
  readonly binHome?: string;
  readonly cliName: string;
  readonly build: string;
}

export interface ServicePaths {
  readonly home: string;
  readonly root: string;
  readonly stateFolder: string;
  readonly current: string;
  readonly lastGood: string;
  readonly bin: string;
  readonly launcher: string;
  readonly launcherTarget: string;
  readonly desktopLauncherTarget: string;
}

export class ServiceLayoutError extends Error {
  override readonly name = 'ServiceLayoutError';
}

function absolute(value: string | undefined, fallback: string): string {
  const chosen = value !== undefined && value !== '' ? value : fallback;
  if (!path.isAbsolute(chosen) || chosen.includes('\0'))
    throw new ServiceLayoutError(`Expected an absolute folder: ${chosen}`);
  return path.normalize(chosen);
}

export function servicePaths(inputs: ServicePathInputs): ServicePaths {
  const home = absolute(inputs.home, inputs.home);
  const data = absolute(inputs.dataHome, path.join(home, '.local/share'));
  const bin = absolute(inputs.binHome, path.join(home, '.local/bin'));
  const suffix = inputs.build === 'stable' ? '' : `-${inputs.build}`;
  const root = path.join(data, inputs.cliName, `service${suffix}`);
  const current = path.join(root, 'current');
  return {
    home,
    root,
    stateFolder: serviceStateFolder(root),
    current,
    lastGood: path.join(root, 'last-good'),
    bin,
    launcher: path.join(bin, inputs.cliName),
    launcherTarget: path.join(current, inputs.cliName),
    desktopLauncherTarget: path.join(
      data,
      inputs.cliName,
      'cli',
      'current',
      inputs.cliName,
    ),
  };
}

export function serviceStateFolder(root: string): string {
  return `${root}.state`;
}

export function recordedServicePaths(
  paths: ServicePaths,
  record: Partial<ServiceInstallRecord>,
): ServicePaths {
  const rooted =
    record.root === undefined ? paths : atServiceRoot(paths, record.root);
  return record.launcher === undefined || record.launcher === null
    ? rooted
    : {
        ...rooted,
        bin: path.dirname(record.launcher),
        launcher: record.launcher,
      };
}

function atServiceRoot(paths: ServicePaths, root: string): ServicePaths {
  const current = path.join(root, 'current');
  return {
    ...paths,
    root,
    stateFolder: serviceStateFolder(root),
    current,
    lastGood: path.join(root, 'last-good'),
    launcherTarget: path.join(current, path.basename(paths.launcherTarget)),
  };
}

export function serviceVersionName(buildVersion: string): string | undefined {
  return VERSION_NAME.test(buildVersion) && !LINK_NAMES.includes(buildVersion)
    ? buildVersion
    : undefined;
}

export function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

export async function lstatIfPresent(file: string): Promise<Stats | null> {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

export async function assertServiceRootPrivateIfPresent(
  root: string,
  home: string,
  folders: ServiceFolders,
): Promise<void> {
  if ((await lstatIfPresent(root)) === null) return;
  await folders.assertPrivate(root, home);
}

export async function privateServiceFolder(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  if (
    !stat.isDirectory() ||
    (process.getuid !== undefined && stat.uid !== process.getuid())
  )
    throw new ServiceLayoutError(
      `Refusing a folder that is a link or another user's: ${directory}`,
    );
}

export async function ensureServiceFolder(
  folder: string,
  home: string,
  folders: ServiceFolders,
  mode: number,
): Promise<string> {
  await folders.assertPrivate(folder, home);
  await fs.mkdir(folder, { recursive: true, mode });
  return checkServiceFolder(folder, home, folders);
}

export async function checkServiceFolder(
  folder: string,
  home: string,
  folders: ServiceFolders,
): Promise<string> {
  const real = await fs.realpath(folder);
  const checked = await folders.assertPrivate(folder, home);
  if (checked !== real)
    throw new ServiceLayoutError(
      `The folder changed while it was checked: ${folder}. Try again.`,
    );
  return real;
}

export async function prepareServiceRoot(
  paths: ServicePaths,
  folders: ServiceFolders,
): Promise<ServicePaths> {
  const root = await ensureServiceFolder(
    paths.root,
    paths.home,
    folders,
    0o700,
  );
  await privateServiceFolder(paths.root);
  return atServiceRoot(paths, root);
}

export async function prepareServiceStateFolder(
  paths: ServicePaths,
  folders: ServiceFolders,
): Promise<void> {
  const { stateFolder, home } = paths;
  await folders.assertPrivate(stateFolder, home);
  await privateServiceFolder(stateFolder);
  if (folders.makePrivate === undefined) await fs.chmod(stateFolder, 0o700);
  else await folders.makePrivate(stateFolder);
  await checkServiceFolder(stateFolder, home, folders);
}

const STILL_OPEN = ['EBUSY', 'ENOTEMPTY'];
const STILL_OPEN_ON_WINDOWS = [...STILL_OPEN, 'EPERM', 'EACCES'];

export async function removeServiceStateFolder(
  { stateFolder }: ServicePaths,
  os: ServiceOs,
): Promise<'absent' | 'removed' | 'in_use'> {
  const stat = await lstatIfPresent(stateFolder);
  if (stat === null) return 'absent';
  const uid = process.getuid?.();
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid))
    throw new ServiceLayoutError(
      `Refusing a folder that is a link or another user's: ${stateFolder}`,
    );
  try {
    await fs.rm(stateFolder, { recursive: true, maxRetries: 3 });
  } catch (error) {
    const codes = os === 'win32' ? STILL_OPEN_ON_WINDOWS : STILL_OPEN;
    if (codes.some((code) => code === errorCode(error))) return 'in_use';
    throw error;
  }
  return 'removed';
}

export async function canonicalServicePaths(
  paths: ServicePaths,
): Promise<ServicePaths> {
  const parent = await fs.realpath(path.dirname(paths.root)).catch(() => null);
  return parent === null
    ? paths
    : atServiceRoot(paths, path.join(parent, path.basename(paths.root)));
}

export async function prepareServiceLockFolder(
  paths: ServicePaths,
): Promise<boolean> {
  const folder = path.dirname(paths.root);
  const created = (await lstatIfPresent(folder)) === null;
  await privateServiceFolder(folder);
  return created;
}

export async function removeEmptyServiceLockFolder(
  paths: ServicePaths,
): Promise<void> {
  await fs.rmdir(path.dirname(paths.root)).catch(() => undefined);
}

export interface ServiceLock {
  readonly release: () => Promise<void>;
}

export type ServiceLockOutcome =
  | { readonly kind: 'held'; readonly lock: ServiceLock }
  | {
      readonly kind: 'busy';
      readonly pid: number | null;
      readonly path: string;
    };

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

async function lockHolder(file: string): Promise<number | null> {
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  const pid = Number(text.trim());
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

async function isLeftByDeadProcess(file: string): Promise<boolean> {
  const holder = await lockHolder(file);
  return holder !== null && !isProcessAlive(holder);
}

async function clearDeadLockFiles(file: string): Promise<void> {
  const folder = path.dirname(file);
  const prefix = `${path.basename(file)}-`;
  for (const entry of await fs.readdir(folder)) {
    if (!entry.startsWith(prefix)) continue;
    const leftover = path.join(folder, entry);
    if (await isLeftByDeadProcess(leftover))
      await fs.rm(leftover, { force: true });
  }
}

async function linkLockFile(file: string): Promise<boolean> {
  const temporary = `${file}-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, `${String(process.pid)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    await fs.link(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    if (errorCode(error) !== 'EEXIST') throw error;
    return false;
  }
  try {
    await fs.rm(temporary, { force: true });
  } catch (error) {
    await fs.rm(file, { force: true });
    throw error;
  }
  return true;
}

async function removeDeadLock(file: string): Promise<void> {
  for (let next = 0; ; next += 1) {
    const claim = `${file}-takeover-${String(next)}`;
    if (await linkLockFile(claim)) {
      try {
        if (await isLeftByDeadProcess(file)) await fs.rm(file, { force: true });
      } finally {
        await fs.rm(claim, { force: true });
      }
      return;
    }
    if (!(await isLeftByDeadProcess(claim))) return;
  }
}

export async function acquireServiceLock(
  paths: Pick<ServicePaths, 'root'>,
): Promise<ServiceLockOutcome> {
  const folder = path.dirname(paths.root);
  const file = path.join(folder, `.${path.basename(paths.root)}${LOCK_SUFFIX}`);
  let triedTakeover = false;
  for (let tries = 0; !(await linkLockFile(file)); tries += 1) {
    const holder = await lockHolder(file);
    const vanished = holder === null && !(await lstatIfPresent(file));
    if (vanished && tries < 4) continue;
    if (triedTakeover || holder === null || isProcessAlive(holder))
      return { kind: 'busy', pid: holder, path: file };
    triedTakeover = true;
    await removeDeadLock(file);
  }
  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    if ((await lockHolder(file)) === process.pid)
      await fs.rm(file, { force: true });
  };
  try {
    await clearDeadLockFiles(file);
  } catch (error) {
    await release();
    throw error;
  }
  return { kind: 'held', lock: { release } };
}

export function serviceRestartHoldFile(root: string): string {
  return path.join(
    path.dirname(root),
    `.${path.basename(root)}-restart${LOCK_SUFFIX}`,
  );
}

export interface ServiceHeldMessage {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly messageId: string;
}

export interface ServiceReplyHold extends ServiceLock {
  readonly readHeld: () => Promise<readonly ServiceHeldMessage[]>;
}

const heldMessagesFile = (root: string): string =>
  `${serviceRestartHoldFile(root)}.held`;

export async function noteServiceHeldMessage(
  root: string,
  { projectId, worktreeId, chatId, messageId }: ServiceHeldMessage,
): Promise<void> {
  const row = JSON.stringify([projectId, worktreeId, chatId, messageId]);
  await fs.appendFile(heldMessagesFile(root), `${row}\n`, { mode: 0o600 });
}

async function readServiceHeldMessages(
  root: string,
): Promise<readonly ServiceHeldMessage[]> {
  let text: string;
  try {
    text = await fs.readFile(heldMessagesFile(root), 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
  const held = new Map<string, ServiceHeldMessage>();
  for (const line of text.split('\n').filter(Boolean)) {
    const row: unknown = JSON.parse(line);
    if (!Array.isArray(row) || row.length !== 4)
      throw new ServiceLayoutError('A held message has an unknown format.');
    const [projectId = '', worktreeId = '', chatId = '', messageId = ''] =
      row.map(String);
    held.set(messageId, { projectId, worktreeId, chatId, messageId });
  }
  return Array.from(held.values());
}

export async function holdServiceReplies({
  root,
}: Pick<ServicePaths, 'root'>): Promise<ServiceReplyHold> {
  const file = serviceRestartHoldFile(root);
  await fs.rm(file, { force: true });
  await fs.rm(heldMessagesFile(root), { force: true });
  await clearDeadLockFiles(file);
  if (!(await linkLockFile(file)))
    throw new ServiceLayoutError(`Another process created ${file}.`);
  return {
    release: async () => {
      if ((await lockHolder(file)) === process.pid)
        await fs.rm(file, { force: true });
    },
    readHeld: () => readServiceHeldMessages(root),
  };
}

export async function isServiceRestarting(root: string): Promise<boolean> {
  const file = serviceRestartHoldFile(root);
  const stat = await lstatIfPresent(file);
  if (stat === null || Date.now() - stat.mtimeMs > RESTART_HOLD_LIMIT_MS)
    return false;
  const holder = await lockHolder(file);
  return holder !== null && isProcessAlive(holder);
}

export interface ServiceTreeSource {
  readonly kind: 'app' | 'archive';
  readonly path: string;
}

export interface ServiceTreeReceipt {
  readonly version: 1;
  readonly cliName: string;
  readonly buildVersion: string;
  readonly source?: ServiceTreeSource;
}

function receiptSource(value: object): ServiceTreeSource | null {
  const source: unknown = Reflect.get(value, 'source');
  if (typeof source !== 'object' || source === null) return null;
  const kind: unknown = Reflect.get(source, 'kind');
  const from: unknown = Reflect.get(source, 'path');
  return (kind === 'app' || kind === 'archive') && typeof from === 'string'
    ? { kind, path: from }
    : null;
}

export async function readServiceTreeReceipt(
  tree: string,
  cliName: string,
): Promise<ServiceTreeReceipt | null> {
  const file = path.join(tree, SERVICE_RECEIPT);
  const stat = await lstatIfPresent(file);
  if (!stat?.isFile()) return null;
  let value: unknown;
  try {
    value = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const buildVersion: unknown = Reflect.get(value, 'buildVersion');
  if (
    Reflect.get(value, 'version') !== 1 ||
    Reflect.get(value, 'cliName') !== cliName ||
    typeof buildVersion !== 'string'
  )
    return null;
  const source = receiptSource(value);
  return {
    version: 1,
    cliName,
    buildVersion,
    ...(source !== null && { source }),
  };
}

async function hasStagingMarker(
  folder: string,
  cliName: string,
): Promise<boolean> {
  const file = path.join(folder, STAGING_MARKER);
  if (!(await lstatIfPresent(file))?.isFile()) return false;
  try {
    const value: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    return (
      typeof value === 'object' &&
      value !== null &&
      Reflect.get(value, 'version') === 1 &&
      Reflect.get(value, 'cliName') === cliName
    );
  } catch {
    return false;
  }
}

export function isServiceOwnEntryName(name: string): boolean {
  return name === STAGING_MARKER || name === SERVICE_RECEIPT;
}

async function removeMarkedStaging(
  folder: string,
  cliName: string,
): Promise<boolean> {
  if (!(await hasStagingMarker(folder, cliName))) {
    if ((await fs.readdir(folder)).length > 0) return false;
    await fs.rmdir(folder);
    return true;
  }
  for (const entry of await fs.readdir(folder))
    if (entry !== STAGING_MARKER)
      await fs.rm(path.join(folder, entry), { recursive: true, force: true });
  await fs.rm(path.join(folder, STAGING_MARKER), { force: true });
  await fs.rmdir(folder);
  return true;
}

async function setVersionTreeAside(
  root: string,
  tree: string,
  cliName: string,
): Promise<string | null> {
  const uid = process.getuid?.();
  const stat = await fs.lstat(tree);
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid))
    return null;
  let marker: fs.FileHandle;
  try {
    marker = await fs.open(
      path.join(tree, STAGING_MARKER),
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENXIO') return null;
    throw error;
  }
  try {
    const opened = await marker.stat();
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      (uid !== undefined && opened.uid !== uid)
    )
      return null;
    await marker.truncate(0);
    await marker.writeFile(`${JSON.stringify({ version: 1, cliName })}\n`);
  } finally {
    await marker.close();
  }
  const staged = path.join(root, `${STAGING_PREFIX}${randomUUID()}`);
  await fs.rename(tree, staged);
  return staged;
}

async function removeVersionTree(
  root: string,
  tree: string,
  cliName: string,
): Promise<boolean> {
  const staged = await setVersionTreeAside(root, tree, cliName);
  if (staged === null) return false;
  await removeMarkedStaging(staged, cliName);
  return true;
}

export interface InstalledVersion {
  readonly name: string;
  readonly buildVersion: string;
}

async function linkedVersion(
  link: string,
  cliName: string,
): Promise<InstalledVersion | null> {
  const stat = await lstatIfPresent(link);
  if (!stat?.isSymbolicLink()) return null;
  return installedVersionNamed(
    path.dirname(link),
    await fs.readlink(link),
    cliName,
  );
}

export async function installedVersionNamed(
  root: string,
  name: string,
  cliName: string,
): Promise<InstalledVersion | null> {
  if (serviceVersionName(name) === undefined) return null;
  const tree = path.join(root, name);
  if (!(await lstatIfPresent(tree))?.isDirectory()) return null;
  const receipt = await readServiceTreeReceipt(tree, cliName);
  return receipt ? { name, buildVersion: receipt.buildVersion } : null;
}

export interface InstalledVersions {
  readonly current: InstalledVersion | null;
  readonly lastGood: InstalledVersion | null;
  readonly versions: readonly string[];
}

export async function readInstalledVersions(
  paths: ServicePaths,
  cliName: string,
): Promise<InstalledVersions> {
  const rootStat = await lstatIfPresent(paths.root);
  if (!rootStat?.isDirectory())
    return { current: null, lastGood: null, versions: [] };
  const versions: string[] = [];
  for (const entry of (await fs.readdir(paths.root)).sort()) {
    if (!VERSION_NAME.test(entry)) continue;
    const stat = await fs.lstat(path.join(paths.root, entry));
    if (
      stat.isDirectory() &&
      (await readServiceTreeReceipt(path.join(paths.root, entry), cliName))
    )
      versions.push(entry);
  }
  return {
    current: await linkedVersion(paths.current, cliName),
    lastGood: await linkedVersion(paths.lastGood, cliName),
    versions,
  };
}

function isServiceLinkName(entry: string): boolean {
  return LINK_NAMES.some(
    (name) => entry === name || entry.startsWith(`.${name}-`),
  );
}

async function pointLink(link: string, target: string): Promise<void> {
  const stat = await lstatIfPresent(link);
  if (stat && !stat.isSymbolicLink())
    throw new ServiceLayoutError(`Not a version link: ${link}`);
  if (stat && (await fs.readlink(link)) === target) return;
  const temporary = path.join(
    path.dirname(link),
    `.${path.basename(link)}-${randomUUID()}`,
  );
  await fs.symlink(target, temporary);
  try {
    await fs.rename(temporary, link);
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function markServiceLastGood(
  paths: ServicePaths,
  version: string,
): Promise<void> {
  await pointLink(paths.lastGood, version);
}

export const LINKED_LAST_GOOD: ServiceLastGoodStore = {
  read: async ({ root }) => {
    const link = path.join(root, 'last-good');
    const stat = await lstatIfPresent(link);
    return stat?.isSymbolicLink() === true ? fs.readlink(link) : null;
  },
  write: ({ root }, version) =>
    pointLink(path.join(root, 'last-good'), version),
};

export async function pointServiceCurrent(
  paths: ServicePaths,
  version: string,
): Promise<void> {
  await pointLink(paths.current, version);
}

export async function clearServiceLeftovers(
  paths: ServicePaths,
  cliName: string,
): Promise<readonly ServiceFolderLeft[]> {
  const left: ServiceFolderLeft[] = [];
  for (const entry of await fs.readdir(paths.root)) {
    const full = path.join(paths.root, entry);
    const stat = await fs.lstat(full);
    if (entry.startsWith(STAGING_PREFIX) && stat.isDirectory())
      try {
        await removeMarkedStaging(full, cliName);
      } catch (error) {
        left.push({
          version: null,
          path: full,
          reason: { kind: 'failed', error },
        });
      }
    else if (
      stat.isSymbolicLink() &&
      !LINK_NAMES.includes(entry) &&
      isServiceLinkName(entry) &&
      (await isOwnVersionLink(paths.root, entry, cliName))
    )
      await fs.unlink(full);
  }
  return left;
}

async function makeMarkedStaging(
  root: string,
  cliName: string,
): Promise<string> {
  const staging = await fs.mkdtemp(path.join(root, STAGING_PREFIX));
  try {
    await fs.writeFile(
      path.join(staging, STAGING_MARKER),
      `${JSON.stringify({ version: 1, cliName })}\n`,
      { flag: 'wx', mode: 0o600 },
    );
  } catch (error) {
    await discardServiceStaging(staging, cliName);
    throw error;
  }
  return staging;
}

export async function discardServiceStaging(
  staging: string,
  cliName: string,
): Promise<void> {
  if (await removeMarkedStaging(staging, cliName)) return;
  await fs
    .rm(path.join(staging, STAGING_MARKER), { force: true })
    .catch(() => undefined);
  await fs.rmdir(staging).catch(() => undefined);
}

export function makeServiceStaging(
  paths: ServicePaths,
  cliName: string,
): Promise<string> {
  return makeMarkedStaging(paths.root, cliName);
}

export type ServicePublishOutcome =
  | { readonly kind: 'published'; readonly replaced: boolean }
  | { readonly kind: 'foreign'; readonly path: string }
  | { readonly kind: 'current' };

export async function publishServiceTree(options: {
  readonly paths: ServicePaths;
  readonly staging: string;
  readonly cliName: string;
  readonly buildVersion: string;
  readonly version: string;
}): Promise<ServicePublishOutcome> {
  const { paths, cliName, version, staging } = options;
  const tree = path.join(paths.root, version);
  const current = await linkedVersion(paths.current, cliName).catch(() => null);
  if (current?.name === version) return { kind: 'current' };
  const existing = await lstatIfPresent(tree);
  if (
    existing &&
    !(existing.isDirectory() && (await readServiceTreeReceipt(tree, cliName)))
  )
    return { kind: 'foreign', path: tree };
  const receipt: ServiceTreeReceipt = {
    version: 1,
    cliName,
    buildVersion: options.buildVersion,
  };
  await fs.writeFile(
    path.join(staging, SERVICE_RECEIPT),
    `${JSON.stringify(receipt)}\n`,
    { flag: 'wx', mode: 0o600 },
  );
  await fs.chmod(staging, 0o755);
  if (existing) {
    const aside = await makeMarkedStaging(paths.root, cliName);
    await fs.rename(tree, path.join(aside, version));
    await fs.rename(staging, tree);
    await discardServiceStaging(aside, cliName);
  } else await fs.rename(staging, tree);
  await clearStagingMarker(tree);
  return { kind: 'published', replaced: existing !== null };
}

export async function clearStagingMarker(tree: string): Promise<void> {
  await fs
    .rm(path.join(tree, STAGING_MARKER), { force: true })
    .catch(() => undefined);
}

export interface ServiceTreeIdentity {
  readonly brandId: string;
  readonly flavor: string;
}

const IDENTITY_MAX_BYTES = 16 * 1024;

export async function readServiceTreeIdentity(
  tree: string,
  daemonName: string,
): Promise<ServiceTreeIdentity | null> {
  const file = path.join(tree, `${daemonName}.identity.json`);
  const stat = await lstatIfPresent(file);
  if (!stat?.isFile() || stat.size > IDENTITY_MAX_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const brandId: unknown = Reflect.get(value, 'brandId');
  const flavor: unknown = Reflect.get(value, 'flavor');
  return typeof brandId === 'string' && typeof flavor === 'string'
    ? { brandId, flavor }
    : null;
}

export type ServiceLauncherState =
  | 'missing'
  | 'service'
  | 'desktop'
  | 'foreign';

export async function readLauncherState(
  paths: ServicePaths,
): Promise<ServiceLauncherState> {
  const stat = await lstatIfPresent(paths.launcher);
  if (!stat) return 'missing';
  if (!stat.isSymbolicLink()) return 'foreign';
  const raw = await fs.readlink(paths.launcher);
  if (raw === paths.launcherTarget) return 'service';
  if (path.resolve(paths.bin, raw) === paths.desktopLauncherTarget)
    return 'desktop';
  return 'foreign';
}

export async function linkServiceLauncher(
  paths: ServicePaths,
  folders: ServiceFolders,
): Promise<{
  readonly state: ServiceLauncherState;
  readonly createdBin: boolean;
}> {
  const before = await readLauncherState(paths);
  if (before !== 'missing') return { state: before, createdBin: false };
  const createdBin = (await lstatIfPresent(paths.bin)) === null;
  await ensureServiceFolder(paths.bin, paths.home, folders, 0o755);
  try {
    await fs.symlink(paths.launcherTarget, paths.launcher);
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
    return { state: await readLauncherState(paths), createdBin };
  }
  return { state: 'service', createdBin };
}

export async function isOwnVersionLink(
  root: string,
  entry: string,
  cliName: string,
): Promise<boolean> {
  const link = path.join(root, entry);
  if (!(await fs.lstat(link)).isSymbolicLink()) return false;
  const target = path.resolve(root, await fs.readlink(link));
  if (
    path.dirname(target) !== path.resolve(root) ||
    serviceVersionName(path.basename(target)) === undefined
  )
    return false;
  const stat = await lstatIfPresent(target);
  return (
    stat === null ||
    (stat.isDirectory() &&
      (await readServiceTreeReceipt(target, cliName)) !== null)
  );
}

export interface ServiceRemoval {
  readonly launcher: ServiceLauncherState | 'removed';
  readonly removedVersions: readonly string[];
  readonly kept: readonly string[];
  readonly inUse: readonly ServiceTreeUser[];
}

function isInFolder(file: string, folder: string, os: ServiceOs): boolean {
  const inside = `${folder}${path.sep}`;
  return os === 'win32'
    ? file.toLowerCase().startsWith(inside.toLowerCase())
    : file.startsWith(inside);
}

export async function removeServiceTrees(options: {
  readonly paths: ServicePaths;
  readonly cliName: string;
  readonly os: ServiceOs;
  readonly commandLink: boolean;
  readonly processes: Pick<ServiceProcesses, 'executables'>;
  readonly keepTree?: string;
}): Promise<ServiceRemoval> {
  const { paths, cliName, keepTree } = options;
  const launcher = options.commandLink
    ? await readLauncherState(paths)
    : 'missing';
  const rootStat = await lstatIfPresent(paths.root);
  const root = rootStat?.isDirectory() ? await fs.realpath(paths.root) : null;
  const inUse =
    root === null
      ? []
      : (await options.processes.executables()).filter(
          ({ pid, executable }) =>
            pid !== process.pid && isInFolder(executable, root, options.os),
        );
  if (inUse.length > 0)
    return { launcher, removedVersions: [], kept: [], inUse };
  if (launcher === 'service') await fs.unlink(paths.launcher);
  const removedLauncher: ServiceRemoval['launcher'] =
    launcher === 'service' ? 'removed' : launcher;
  if (root === null)
    return {
      launcher: removedLauncher,
      removedVersions: [],
      kept: [],
      inUse: [],
    };
  const removedVersions: string[] = [];
  const kept: string[] = [];
  const spared =
    keepTree === undefined
      ? null
      : path.relative(root, await fs.realpath(keepTree));
  const entries = (await fs.readdir(paths.root)).sort();
  for (const entry of entries.filter(isServiceLinkName)) {
    if (await isOwnVersionLink(paths.root, entry, cliName))
      await fs.unlink(path.join(paths.root, entry));
    else kept.push(entry);
  }
  for (const entry of entries) {
    if (isServiceLinkName(entry) || entry === spared) continue;
    const full = path.join(paths.root, entry);
    const stat = await fs.lstat(full);
    if (entry.startsWith(STAGING_PREFIX) && stat.isDirectory()) {
      if (!(await removeMarkedStaging(full, cliName))) kept.push(entry);
    } else if (
      stat.isDirectory() &&
      (await readServiceTreeReceipt(full, cliName)) &&
      (await removeVersionTree(paths.root, full, cliName))
    )
      removedVersions.push(entry);
    else kept.push(entry);
  }
  if (kept.length === 0 && (spared === null || !entries.includes(spared)))
    await fs.rmdir(paths.root);
  return {
    launcher: removedLauncher,
    removedVersions,
    kept: kept.sort(),
    inUse: [],
  };
}

export type ServiceFolderLeftReason =
  | { readonly kind: 'in_use'; readonly users: readonly ServiceTreeUser[] }
  | { readonly kind: 'use_unread'; readonly error?: unknown }
  | { readonly kind: 'unsafe' }
  | { readonly kind: 'failed'; readonly error: unknown };

export interface ServiceFolderLeft {
  readonly version: string | null;
  readonly path: string;
  readonly reason: ServiceFolderLeftReason;
}

export interface OlderVersionRemoval {
  readonly removedVersions: readonly string[];
  readonly removedLeftovers: number;
  readonly left: readonly ServiceFolderLeft[];
}

async function runsInstalledVersion(
  program: string,
  roots: readonly string[],
  cliName: string,
  os: ServiceOs,
): Promise<boolean> {
  const name = path.basename(path.dirname(program));
  for (const root of roots)
    if (
      isInFolder(program, path.join(root, name), os) &&
      (await installedVersionNamed(root, name, cliName)) !== null
    )
      return true;
  return false;
}

async function namedVersions(
  paths: ServicePaths,
  { layout, lastGood }: Pick<ServicePlatform, 'layout' | 'lastGood'>,
  program: string | undefined,
  isInstalled: (program: string) => Promise<boolean>,
): Promise<readonly string[]> {
  if (
    layout.program === 'version' &&
    (program === undefined || !(await isInstalled(program)))
  )
    throw new ServiceLayoutError(
      "The service's definition names no installed version.",
    );
  const names = program === undefined ? [] : [path.dirname(program)];
  for (const link of [paths.current, paths.lastGood])
    if ((await lstatIfPresent(link))?.isSymbolicLink())
      names.push(await fs.readlink(link));
  const recorded = await lastGood.read(paths);
  if (recorded !== null) names.push(recorded);
  return names.map((name) => path.basename(name));
}

async function folderUse(
  roots: readonly string[],
  entry: string,
  os: ServiceOs,
  processes: Pick<ServiceProcesses, 'executablesOrCommands'>,
): Promise<ServiceFolderLeftReason | null> {
  let running: readonly ServiceTreeUser[];
  try {
    running = await processes.executablesOrCommands();
  } catch (error) {
    return { kind: 'use_unread', error };
  }
  if (!running.some(({ pid }) => pid === process.pid))
    return { kind: 'use_unread' };
  const folders = roots.flatMap((root) =>
    [entry, ...LINK_NAMES].map((name) => path.join(root, name)),
  );
  const users = running.filter(({ executable }) =>
    folders.some((folder) => isInFolder(executable, folder, os)),
  );
  return users.length > 0 ? { kind: 'in_use', users } : null;
}

export async function removeOlderVersions(options: {
  readonly paths: ServicePaths;
  readonly cliName: string;
  readonly os: ServiceOs;
  readonly platform: Pick<ServicePlatform, 'layout' | 'lastGood' | 'processes'>;
  readonly program: string | undefined;
  readonly keep: readonly string[];
}): Promise<OlderVersionRemoval> {
  const { paths, cliName, os, platform } = options;
  const root = await fs.realpath(paths.root);
  const roots = [root, paths.root];
  const comparable = (name: string): string =>
    os === 'win32' ? name.toLowerCase() : name;
  const named = await namedVersions(
    paths,
    platform,
    options.program,
    (program) => runsInstalledVersion(program, roots, cliName, os),
  );
  const keep = new Set([...options.keep, ...named].map(comparable));
  const removedVersions: string[] = [];
  let removedLeftovers = 0;
  const left: ServiceFolderLeft[] = [];
  for (const entry of (await fs.readdir(root)).sort()) {
    if (keep.has(comparable(entry))) continue;
    const isLeftover = entry.startsWith(STAGING_PREFIX);
    if (!isLeftover && serviceVersionName(entry) === undefined) continue;
    const version = isLeftover ? null : entry;
    let at = path.join(root, entry);
    const leave = (reason: ServiceFolderLeftReason): void => {
      left.push({ version, path: at, reason });
    };
    try {
      if (!(await lstatIfPresent(at))?.isDirectory()) continue;
      const isOurs = isLeftover
        ? await hasStagingMarker(at, cliName)
        : (await readServiceTreeReceipt(at, cliName))?.buildVersion === entry;
      if (!isOurs) continue;
      const use = await folderUse(roots, entry, os, platform.processes);
      if (use !== null) {
        leave(use);
        continue;
      }
      if (!isLeftover) {
        const aside = await setVersionTreeAside(root, at, cliName);
        if (aside === null) {
          leave({ kind: 'unsafe' });
          continue;
        }
        at = aside;
      }
      if (!(await removeMarkedStaging(at, cliName))) leave({ kind: 'unsafe' });
      else if (isLeftover) removedLeftovers += 1;
      else removedVersions.push(entry);
    } catch (error) {
      leave({ kind: 'failed', error });
    }
  }
  return { removedVersions, removedLeftovers, left };
}
