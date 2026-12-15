import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { lstat, opendir, readdir, readlink } from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import {
  skillEntryId,
  type CatalogSkillRef,
  CatalogSkillFrontmatterSchema,
  type CatalogSkillCloudShare,
  type CatalogSkillRow,
} from '@canopy/protocol/canopy-core';
import { normalizeInstalledAt } from '@canopy/protocol/installed-items';
import { parseShareRemoteMetadata } from '@canopy/protocol/sharing';
import {
  BUILT_IN_SKILL_SOURCE_ID,
  CUSTOM_SKILL_SOURCE_ID,
} from '@canopy/protocol/skills';
import {
  ContainedPathRefusedError,
  isPathInside,
  resolveContainedRealPath,
  withContainedFile,
} from '../path-safety';
import { getSkillSourceDirectoryName } from './invocable-inventory-helpers';
import {
  parseSkillLock,
  skillLockEntryString,
  type SkillLockRow,
} from './skill-lock-read';

/*
 * CAN-4483: the daemon's read-only `core.catalog.skill.list`, over the skill
 * stores Electron main writes under `<data>/skills` (source folders named
 * as main names them on each OS) and the bundled skills `build:core-daemon`
 * stages beside the daemon. It answers what Electron main's list
 * answers while the workspace-context gate is off, or refuses so main reads
 * in process. It never writes: no lock migration, no custom-save recovery,
 * no damaged copy set aside. Every file opens through path-safety, without
 * following a link; a link, a file over its bound, a lock that is not version
 * 2 or a row main's list would fail on is a refusal, never a guess. Built-in
 * and custom rows carry an empty `source`: their label is the build brand's,
 * which only Electron main holds, and main's route fills it.
 */

/** Electron main's fixed text for this refusal (CATALOG_SKILL_REFUSAL_ERRORS). */
export const SKILL_STORE_UNAVAILABLE_MESSAGE =
  'Skills cannot be read right now.';

/** Why the daemon refused; logged by Electron main with its fallback, never a path. */
export type SkillStoreRefusalReason =
  | 'bundled_dir_unknown'
  | 'lock_not_current'
  | 'custom_recovery_pending'
  | 'contained_path'
  | 'too_large'
  | 'row_unreadable'
  | 'read_failed';

export class SkillStoreReadRefusedError extends Error {
  readonly reason: SkillStoreRefusalReason;

  constructor(reason: SkillStoreRefusalReason) {
    super(`Skill list refused: ${reason}`);
    this.name = 'SkillStoreReadRefusedError';
    this.reason = reason;
  }
}

/** The bounds Electron main's skill file reads use (skill-service.ts). */
export const SKILL_STORE_MAX_FILE_BYTES = 512 * 1024;
export const SKILL_STORE_MAX_ENTRIES_VISITED = 2_000;
/** Electron main's installed-folder fingerprint bound. */
export const SKILL_STORE_MAX_FINGERPRINT_ENTRIES = 2 * 1024;
/** The JSON stores beside the skills: under the daemon's 8 MiB frame. */
export const SKILL_STORE_MAX_STORE_BYTES = 8 * 1024 * 1024;
/** The wire's row bound; main slices to it too. */
const MAX_ROWS = 10_000;

const SKILLS_DIR = 'skills';
const LOCK_FILE = 'skills-lock.json';
const UPDATE_STATUS_FILE = 'update-status.json';
const SHARE_LINKS_FILE = '.share-links.json';
const CONSENTS_FILE = '.cloud-copy-consents.json';
const CONSENTS_FILE_VERSION = 1;
const SKILL_FILE = 'SKILL.md';
/** A custom save's leftovers Electron main recovers when it lists them. */
const CUSTOM_RECOVERY_PREFIXES: readonly string[] = [
  '.canopy-skill-swap-',
  '.canopy-skill-stage-',
  '.canopy-skill-trash-',
];
/** Electron main's built-in source ids that need no brand to recognise. */
const BUILT_IN_SOURCE_IDS: readonly string[] = [
  BUILT_IN_SKILL_SOURCE_ID,
  'builtin',
  'builtin/app',
];
const INSTALLED_SOURCE_PREFIXES: readonly string[] = [
  'github:',
  'url:',
  'local:',
];
const INSTALLED_CLOUD_COPY_SOURCE_TYPES: readonly string[] = [
  'github',
  'url',
  'local',
];
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;
const SKILL_CONTENT_HASH = /^[a-f0-9]{64}$/;

export interface SkillStoreListOptions {
  /** The daemon's canonical data root. */
  readonly dataRoot: string;
  /** The bundled skills staged beside the daemon, if it has them. */
  readonly bundledSkillsDir?: string;
  readonly platform: NodeJS.Platform;
}

interface StoreRow {
  readonly sourceId: string;
  readonly name: string;
  readonly description: string;
  readonly source: string;
  readonly installedAt: string;
  readonly updatedAt: string;
  readonly updateAvailable: boolean;
  readonly origin: CatalogSkillRow['origin'];
}

interface Remote {
  readonly remoteId: string;
  readonly contentHash: string;
}

interface Consent {
  readonly remoteId: string;
  readonly sourceFingerprint?: string;
}

function refuse(reason: SkillStoreRefusalReason): never {
  throw new SkillStoreReadRefusedError(reason);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function hasCode(error: unknown, ...codes: string[]): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    codes.includes(error.code)
  );
}

/** A path-safety refusal or an over-bound file refuses; anything else is the caller's. */
function rethrowRefusal(error: unknown): void {
  if (error instanceof SkillStoreReadRefusedError) throw error;
  if (error instanceof ContainedPathRefusedError) refuse('contained_path');
}

const clip = (value: string, max: number): string => value.slice(0, max);

/** `skill-service.ts` isSafeSegment, for POSIX hosts. */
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

/** Main recognises brand-named built-in ids this host can't; those refuse. */
function builtinKind(sourceId: string): 'builtin' | 'not' | 'unknown' {
  if (BUILT_IN_SOURCE_IDS.includes(sourceId)) return 'builtin';
  return sourceId.startsWith('builtin:') || sourceId.startsWith('builtin/')
    ? 'unknown'
    : 'not';
}

/**
 * A file's bytes through path-safety, bounded; null when it is absent. A
 * path-safety refusal is thrown as it is, for the caller to judge as main's
 * read of the same file would.
 */
async function readContained(
  root: string,
  file: string,
  maxBytes: number,
): Promise<Buffer | null> {
  try {
    return await withContainedFile(root, file, async (handle) => {
      const { size } = await handle.stat();
      if (size > maxBytes) refuse('too_large');
      const bytes = await handle.readFile();
      if (bytes.length > maxBytes) refuse('too_large');
      return bytes;
    });
  } catch (error) {
    if (error instanceof SkillStoreReadRefusedError) throw error;
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  }
}

/** A store file main reads whole; any read failure but absence refuses. */
async function readStore(root: string, name: string): Promise<Buffer | null> {
  try {
    return await readContained(
      root,
      path.join(root, name),
      SKILL_STORE_MAX_STORE_BYTES,
    );
  } catch (error) {
    rethrowRefusal(error);
    return refuse('read_failed');
  }
}

/** `frontmatter.ts` parseFrontmatter(...)?.description || '', or a refusal main's clip would hit. */
function descriptionOf(content: string | null): string {
  if (!content) return '';
  const match = content.match(FRONTMATTER_RE);
  let frontmatter: unknown = null;
  if (match) {
    try {
      frontmatter = yaml.load(match[1] ?? '');
    } catch {
      frontmatter = null;
    }
  }
  const value: unknown =
    frontmatter === null || frontmatter === undefined
      ? undefined
      : Reflect.get(Object(frontmatter), 'description');
  const description: unknown = value || '';
  return typeof description === 'string'
    ? description
    : refuse('row_unreadable');
}

/**
 * `safeReadText` of a SKILL.md: null when it can't be read. A link anywhere
 * below `root`, or a file over the bound, refuses.
 */
async function readSkillText(
  root: string,
  file: string,
): Promise<string | null> {
  try {
    const bytes = await readContained(root, file, SKILL_STORE_MAX_FILE_BYTES);
    return bytes === null ? null : bytes.toString('utf8');
  } catch (error) {
    if (error instanceof SkillStoreReadRefusedError) throw error;
    // Main reads a folder named SKILL.md as no text.
    if (
      error instanceof ContainedPathRefusedError &&
      error.reason === 'not-a-file'
    )
      return null;
    // Main follows a link; the daemon refuses and main reads in process.
    rethrowRefusal(error);
    return null;
  }
}

/** The entry under `root` without following a link; null when absent. */
async function containedEntry(
  root: string,
  candidate: string,
): Promise<Stats | null> {
  try {
    await resolveContainedRealPath(root, candidate);
    return await lstat(candidate);
  } catch (error) {
    rethrowRefusal(error);
    if (hasCode(error, 'ENOENT', 'ENOTDIR')) return null;
    throw error;
  }
}

/** A directory's entries, bounded as main's listing is. */
async function listDirectory(directory: string): Promise<Dirent[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  if (entries.length > SKILL_STORE_MAX_ENTRIES_VISITED) refuse('too_large');
  return entries;
}

function parseUpdateStatus(bytes: Buffer | null): Record<string, boolean> {
  const status = Object.create(null) as Record<string, boolean>;
  if (bytes === null) return status;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return status;
  }
  if (typeof parsed !== 'object' || parsed === null) return status;
  for (const [key, value] of Object.entries(parsed))
    if (typeof value === 'boolean') status[key] = value;
  return status;
}

/** The share links' remote ids and hashes; a damaged store reads as none, as in main. */
function parseShareLinks(bytes: Buffer | null): Map<string, Remote> {
  const links = new Map<string, Remote>();
  if (bytes === null) return links;
  // Main reads bytes that are not UTF-8 as damaged, so as no links.
  if (!isUtf8(bytes)) return links;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return links;
  }
  if (!isRecord(parsed)) return links;
  const read = new Map<string, Remote>();
  for (const [localId, value] of Object.entries(parsed)) {
    const remote = parseShareRemoteMetadata(value);
    if (!remote) return links;
    read.set(localId, {
      remoteId: remote.remoteId,
      contentHash: remote.contentHash,
    });
  }
  return read;
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

/**
 * The consents' remote ids and folder fingerprints, for the consents main's
 * store parses; a damaged, newer or unreadable file reads as none, as in main.
 */
function parseConsents(bytes: Buffer | null): Map<string, Consent> {
  const consents = new Map<string, Consent>();
  if (bytes === null) return consents;
  if (!isUtf8(bytes)) return consents;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return consents;
  }
  if (!isRecord(parsed)) return consents;
  let entries: Record<string, unknown>;
  if (!('version' in parsed)) entries = { ...parsed };
  else if (parsed.version !== CONSENTS_FILE_VERSION) return consents;
  else if (isRecord(parsed.entries)) entries = { ...parsed.entries };
  else return consents;
  for (const [localId, value] of Object.entries(entries)) {
    if (!isRecord(value)) continue;
    const {
      accountId,
      remoteId,
      keepInStep,
      consentedAt,
      selectedOptionalResourceIds,
      files,
      withheld,
      sourceFingerprint,
    } = value;
    if (
      typeof accountId !== 'string' ||
      typeof remoteId !== 'string' ||
      typeof keepInStep !== 'boolean' ||
      typeof consentedAt !== 'string' ||
      !isStringArray(selectedOptionalResourceIds) ||
      !isStringArray(files) ||
      !isStringArray(withheld)
    )
      continue;
    consents.set(localId, {
      remoteId,
      ...(typeof sourceFingerprint === 'string' ? { sourceFingerprint } : {}),
    });
  }
  return consents;
}

/** One list's reads of the skills root and the bundled skills. */
class SkillStoreRead {
  private consents: Map<string, Consent> | undefined;

  constructor(
    private readonly skillsRoot: string,
    private readonly bundledRoot: string,
    private readonly lockRows: ReadonlyMap<string, SkillLockRow>,
    readonly platform: NodeJS.Platform,
  ) {}

  /** Main's folder for a source: the id itself, escaped on Windows (`skills/paths.ts`). */
  sourceDir(sourceId: string): string {
    return path.join(
      this.skillsRoot,
      getSkillSourceDirectoryName(sourceId, this.platform),
    );
  }

  /** `skill-service.ts` getSkillDir. */
  skillDir(sourceId: string, skillName: string): string {
    return path.join(this.sourceDir(sourceId), skillName);
  }

  async description(root: string, directory: string): Promise<string> {
    return descriptionOf(
      await readSkillText(root, path.join(directory, SKILL_FILE)),
    );
  }

  async consent(localId: string): Promise<Consent | null> {
    this.consents ??= parseConsents(
      await readStore(this.skillsRoot, CONSENTS_FILE),
    );
    return this.consents.get(localId) ?? null;
  }

  /** `skill-service.ts` parseRawSkillIdentity, for `<sourceId>/<name>` ids. */
  private rawIdentity(sourceId: string, skillName: string): boolean {
    if (!isSafeSegment(sourceId) || !isSafeSegment(skillName)) return false;
    const kind = builtinKind(sourceId);
    if (kind === 'unknown') return refuse('row_unreadable');
    if (kind === 'builtin' || sourceId === CUSTOM_SKILL_SOURCE_ID) return true;
    const entry = this.lockRows.get(`${sourceId}/${skillName}`);
    return entry?.sourceType === 'local' && entry.entrySourceId === sourceId;
  }

  /** `skill-service.ts` installedCloudCopyIdentity. */
  private installedIdentity(sourceId: string, skillName: string): boolean {
    if (!isSafeSegment(sourceId) || !isSafeSegment(skillName)) return false;
    const kind = builtinKind(sourceId);
    if (kind === 'unknown') return refuse('row_unreadable');
    if (kind === 'builtin' || sourceId === CUSTOM_SKILL_SOURCE_ID) return false;
    const entry = this.lockRows.get(`${sourceId}/${skillName}`);
    return (
      entry !== undefined &&
      entry.entrySourceId === sourceId &&
      INSTALLED_CLOUD_COPY_SOURCE_TYPES.includes(entry.sourceType)
    );
  }

  /**
   * `skill-service.ts` resolveCanonicalSkillDirForRead: the skill's folder,
   * every component below its root a real directory entry, or null where
   * main's read throws.
   */
  private async skillFolder(
    sourceId: string,
    skillName: string,
  ): Promise<{ root: string; folder: string } | null> {
    const builtin = builtinKind(sourceId) === 'builtin';
    const root = builtin ? this.bundledRoot : this.skillsRoot;
    const folder = builtin
      ? path.join(this.bundledRoot, skillName)
      : this.skillDir(sourceId, skillName);
    if (folder === root || !isPathInside(root, folder)) return null;
    try {
      await resolveContainedRealPath(root, folder);
      return (await lstat(folder)).isDirectory() ? { root, folder } : null;
    } catch {
      return null;
    }
  }

  /**
   * The SKILL.md text main's raw read hashes, or null where that read throws.
   * A SKILL.md over the bound refuses, since main would hash it.
   */
  private async skillFileText(
    sourceId: string,
    skillName: string,
  ): Promise<string | null> {
    const located = await this.skillFolder(sourceId, skillName);
    if (located === null) return null;
    try {
      const bytes = await readContained(
        located.root,
        path.join(located.folder, SKILL_FILE),
        SKILL_STORE_MAX_FILE_BYTES,
      );
      return bytes === null ? null : bytes.toString('utf8');
    } catch (error) {
      if (error instanceof SkillStoreReadRefusedError) throw error;
      return null;
    }
  }

  /**
   * `skill-service.ts` fingerprintInstalledSkillForCloudCopy: every path,
   * each file's SHA-256 and each link's target, without following links.
   * Null where main's throws; a file over the bound refuses.
   */
  private async fingerprint(
    sourceId: string,
    skillName: string,
  ): Promise<string | null> {
    if (!this.installedIdentity(sourceId, skillName)) return null;
    const located = await this.skillFolder(sourceId, skillName);
    if (located === null) return null;
    const fingerprint = createHash('sha256');
    let entries = 0;
    const walk = async (dir: string, relativeDir: string): Promise<void> => {
      for (const name of (await readdir(dir)).sort()) {
        entries += 1;
        if (entries > SKILL_STORE_MAX_FINGERPRINT_ENTRIES)
          throw new Error('too many entries');
        const absolute = path.join(dir, name);
        const relative = relativeDir === '' ? name : `${relativeDir}/${name}`;
        const stats = await lstat(absolute);
        if (stats.isSymbolicLink()) {
          fingerprint.update(
            `link\0${relative}\0${await readlink(absolute)}\n`,
          );
        } else if (stats.isDirectory()) {
          fingerprint.update(`dir\0${relative}\n`);
          await walk(absolute, relative);
        } else if (stats.isFile()) {
          const bytes = await readContained(
            located.root,
            absolute,
            SKILL_STORE_MAX_FILE_BYTES,
          );
          if (bytes === null) throw new Error('file went away');
          const content = createHash('sha256').update(bytes).digest('hex');
          fingerprint.update(`file\0${relative}\0${content}\n`);
        } else {
          fingerprint.update(`other\0${relative}\n`);
        }
      }
    };
    try {
      await walk(located.folder, '');
    } catch (error) {
      if (error instanceof SkillStoreReadRefusedError) throw error;
      return null;
    }
    return fingerprint.digest('hex');
  }

  /** core-skill-catalog-host.ts cloudShareOf, for an author's share link. */
  async cloudShare(
    row: StoreRow,
    remote: Remote | undefined,
  ): Promise<CatalogSkillCloudShare | undefined> {
    if (
      remote === undefined ||
      remote.remoteId === '' ||
      remote.remoteId.length > 512
    )
      return undefined;
    const installedCopy =
      row.origin === 'installed' && isInstalledSourceId(row.sourceId);
    const identified = installedCopy
      ? this.installedIdentity(row.sourceId, row.name)
      : this.rawIdentity(row.sourceId, row.name);
    const text = identified
      ? await this.skillFileText(row.sourceId, row.name)
      : null;
    let localContentHash =
      text === null
        ? null
        : createHash('sha256').update(text, 'utf8').digest('hex');
    if (localContentHash !== null && installedCopy) {
      const localId = `${row.sourceId}/${row.name}`;
      const consent = await this.consent(localId);
      const unchanged =
        consent !== null &&
        consent.remoteId === remote.remoteId &&
        consent.sourceFingerprint !== undefined &&
        (await this.fingerprint(row.sourceId, row.name)) ===
          consent.sourceFingerprint;
      if (!unchanged) localContentHash = null;
    }
    return {
      role: 'author',
      remoteId: remote.remoteId,
      linkedContentHash: SKILL_CONTENT_HASH.test(remote.contentHash)
        ? remote.contentHash
        : null,
      localContentHash,
    };
  }
}

/** `installed-skill-cloud-copy.ts` isInstalledSkillSourceId. */
function isInstalledSourceId(sourceId: string): boolean {
  return (
    INSTALLED_SOURCE_PREFIXES.some((prefix) => sourceId.startsWith(prefix)) &&
    !sourceId.includes('/') &&
    builtinKind(sourceId) === 'not' &&
    sourceId !== CUSTOM_SKILL_SOURCE_ID
  );
}

async function lockRowsOf(
  read: SkillStoreRead,
  rows: readonly SkillLockRow[],
  updateStatus: Record<string, boolean>,
  skillsRoot: string,
): Promise<StoreRow[]> {
  const listed: StoreRow[] = [];
  for (const entry of rows) {
    if (builtinKind(entry.sourceId) === 'unknown') refuse('row_unreadable');
    if (
      !isSafeSegment(entry.sourceId) ||
      !isSafeSegment(entry.skillName) ||
      (read.platform === 'win32' &&
        !safeFileName(entry.skillName, read.platform))
    )
      refuse('contained_path');
    const directory = read.skillDir(entry.sourceId, entry.skillName);
    if ((await containedEntry(skillsRoot, directory)) === null) continue;
    if (typeof entry.updatedAt !== 'string') refuse('row_unreadable');
    listed.push({
      sourceId: entry.sourceId,
      name: entry.skillName,
      description: await read.description(skillsRoot, directory),
      source: entry.source,
      installedAt: normalizeInstalledAt(entry.installedAt) ?? '',
      updatedAt: entry.updatedAt,
      updateAvailable: updateStatus[entry.key] ?? false,
      origin: 'installed',
    });
  }
  return listed;
}

async function builtinRows(
  read: SkillStoreRead,
  bundledRoot: string,
): Promise<StoreRow[]> {
  const root = await containedEntry(bundledRoot, bundledRoot);
  if (root === null) return [];
  if (!root.isDirectory()) refuse('contained_path');
  const listed: StoreRow[] = [];
  for (const entry of await listDirectory(bundledRoot)) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(bundledRoot, entry.name);
    const skillFile = await containedEntry(
      bundledRoot,
      path.join(directory, SKILL_FILE),
    );
    if (skillFile === null) continue;
    if (skillFile.isSymbolicLink()) refuse('contained_path');
    listed.push({
      sourceId: BUILT_IN_SKILL_SOURCE_ID,
      name: entry.name,
      description: await read.description(bundledRoot, directory),
      source: '',
      installedAt: '',
      updatedAt: '',
      updateAvailable: false,
      origin: 'builtin',
    });
  }
  return listed;
}

async function customRows(
  read: SkillStoreRead,
  skillsRoot: string,
): Promise<StoreRow[]> {
  const customDir = read.sourceDir(CUSTOM_SKILL_SOURCE_ID);
  const found = await containedEntry(skillsRoot, customDir);
  if (found === null) return [];
  if (!found.isDirectory()) refuse('row_unreadable');
  const entries = await listDirectory(customDir);
  // Main queues a recovery when it lists these; the daemon never repairs.
  if (
    entries.some((entry) =>
      CUSTOM_RECOVERY_PREFIXES.some((prefix) => entry.name.startsWith(prefix)),
    )
  )
    refuse('custom_recovery_pending');
  const listed: StoreRow[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
    const directory = path.join(customDir, entry.name);
    let skillFile: Stats | null;
    try {
      skillFile = await containedEntry(
        skillsRoot,
        path.join(directory, SKILL_FILE),
      );
    } catch (error) {
      if (error instanceof SkillStoreReadRefusedError) throw error;
      skillFile = null;
    }
    if (skillFile === null) continue;
    if (skillFile.isSymbolicLink()) refuse('contained_path');
    listed.push({
      sourceId: CUSTOM_SKILL_SOURCE_ID,
      name: entry.name,
      description: await read.description(skillsRoot, directory),
      source: '',
      installedAt: '',
      updatedAt: skillFile.mtime.toISOString(),
      updateAvailable: false,
      origin: 'custom',
    });
  }
  return listed;
}

/**
 * The rows Electron main's `core.catalog.skill.list` answers while the
 * workspace-context gate is off, built-in and custom labels left empty, or a
 * SkillStoreReadRefusedError.
 */
export async function listSkillStoreRows(
  options: SkillStoreListOptions,
): Promise<CatalogSkillRow[]> {
  const bundled = options.bundledSkillsDir;
  if (bundled === undefined || !path.isAbsolute(bundled))
    return refuse('bundled_dir_unknown');
  const bundledRoot = path.resolve(bundled);
  const skillsRoot = path.join(options.dataRoot, SKILLS_DIR);
  try {
    const lock = await currentSkillLock(skillsRoot, options.platform);
    let updateStatus: Record<string, boolean>;
    try {
      updateStatus = parseUpdateStatus(
        await readContained(
          skillsRoot,
          path.join(skillsRoot, UPDATE_STATUS_FILE),
          SKILL_STORE_MAX_STORE_BYTES,
        ),
      );
    } catch (error) {
      rethrowRefusal(error);
      updateStatus = Object.create(null) as Record<string, boolean>;
    }
    const links = parseShareLinks(
      await readStore(skillsRoot, SHARE_LINKS_FILE),
    );
    const lockRows = new Map(lock.rows.map((row) => [row.key, row]));
    const read = new SkillStoreRead(
      skillsRoot,
      bundledRoot,
      lockRows,
      options.platform,
    );
    const rows = [
      ...(await lockRowsOf(read, lock.rows, updateStatus, skillsRoot)),
      ...(await builtinRows(read, bundledRoot)),
      ...(await customRows(read, skillsRoot)),
    ];
    rows.sort((a, b) => a.name.localeCompare(b.name));
    const answered: CatalogSkillRow[] = [];
    for (const row of rows.slice(0, MAX_ROWS)) {
      const key = `${row.sourceId}/${row.name}`;
      const entry =
        row.origin === 'installed' ? lock.entries.get(key) : undefined;
      const hash = skillLockEntryString(entry, 'skillFolderHash');
      const cloudShare = await read.cloudShare(row, links.get(key));
      answered.push({
        entryId: skillEntryId({ sourceId: row.sourceId, skillName: row.name }),
        sourceId: row.sourceId,
        skillName: row.name,
        description: clip(row.description, 4096),
        source: clip(row.source, 1024),
        origin: row.origin,
        installedAt: clip(row.installedAt, 64),
        updatedAt: clip(row.updatedAt, 64),
        updateAvailable: row.updateAvailable,
        version:
          entry === undefined
            ? null
            : {
                skillFolderHash:
                  hash !== null && hash !== '' ? hash.slice(0, 128) : null,
                skillPath: clip(
                  skillLockEntryString(entry, 'skillPath') ?? '',
                  4096,
                ),
              },
        ...(cloudShare === undefined ? {} : { cloudShare }),
      });
    }
    return answered;
  } catch (error) {
    if (error instanceof SkillStoreReadRefusedError) throw error;
    // Never an fs message or a path: a refusal main reads in process on.
    return refuse('read_failed');
  }
}

async function currentSkillLock(
  root: string,
  platform: NodeJS.Platform,
): Promise<Extract<ReturnType<typeof parseSkillLock>, { state: 'current' }>> {
  const bytes = await readStore(root, LOCK_FILE);
  const lock = parseSkillLock(bytes?.toString('utf8') ?? null);
  if (lock.state !== 'current') return refuse('lock_not_current');
  for (const dir of [
    root,
    path.join(
      root,
      getSkillSourceDirectoryName(CUSTOM_SKILL_SOURCE_ID, platform),
    ),
  ]) {
    if (!(await containedEntry(root, dir))) continue;
    for (const entry of await listDirectory(dir)) {
      const name = entry.name.toLowerCase();
      if (
        name.startsWith('.canopy-uninstall-') ||
        CUSTOM_RECOVERY_PREFIXES.some((prefix) => name.startsWith(prefix))
      )
        refuse('custom_recovery_pending');
    }
  }
  return lock;
}

export async function installedSkillNames(
  { dataRoot, platform }: SkillStoreListOptions,
  sourceId: string,
): Promise<Set<string>> {
  const root = path.join(dataRoot, SKILLS_DIR);
  const lock = await currentSkillLock(root, platform);
  const names = new Set<string>();
  for (const row of lock.rows) {
    if (row.entrySourceId !== sourceId) continue;
    if (!safeFileName(row.skillName, platform)) refuse('contained_path');
    if (
      await containedEntry(
        root,
        path.join(
          root,
          getSkillSourceDirectoryName(sourceId, platform),
          row.skillName,
        ),
      )
    )
      names.add(row.skillName);
  }
  return names;
}

function safeFileName(name: string, platform: NodeJS.Platform): boolean {
  return (
    isSafeSegment(name) &&
    !name.startsWith('.') &&
    (platform !== 'win32' ||
      (!/[<>:"|?*]|[. ]$/.test(name) &&
        !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)))
  );
}

async function location(
  options: SkillStoreListOptions,
  skill: CatalogSkillRef,
): Promise<{ root: string; dir: string }> {
  const { sourceId, skillName } = skill;
  const store = path.join(options.dataRoot, SKILLS_DIR);
  await currentSkillLock(store, options.platform);
  const kind = builtinKind(sourceId);
  if (!safeFileName(skillName, options.platform) || kind === 'unknown')
    return refuse('contained_path');
  if (kind === 'builtin') {
    const root = options.bundledSkillsDir;
    if (!root || !path.isAbsolute(root)) return refuse('bundled_dir_unknown');
    return { root, dir: path.join(root, skillName) };
  }
  if (
    !isSafeSegment(sourceId) ||
    sourceId.includes('\0') ||
    sourceId.startsWith('.')
  )
    return refuse('contained_path');
  return {
    root: store,
    dir: path.join(
      store,
      getSkillSourceDirectoryName(sourceId, options.platform),
      skillName,
    ),
  };
}

export async function listSkillFiles(
  options: SkillStoreListOptions,
  skill: CatalogSkillRef,
): Promise<{ entryId: string; files: string[]; truncated: boolean }> {
  const { root, dir } = await location(options, skill);
  const pending = [''];
  const files: string[] = [];
  let visited = 0;
  let truncated = false;
  outer: while (pending.length) {
    const base = pending.pop() ?? '';
    const current = await resolveContainedRealPath(root, path.join(dir, base));
    const directory = await opendir(current);
    try {
      await resolveContainedRealPath(root, current);
      for (;;) {
        const entry = await directory.read();
        if (!entry) break;
        if (++visited > SKILL_STORE_MAX_ENTRIES_VISITED) {
          truncated = true;
          break outer;
        }
        if (entry.name.startsWith('.')) continue;
        const relative = base ? base + '/' + entry.name : entry.name;
        if (entry.isDirectory()) pending.push(relative);
        else if (entry.isFile() && relative !== SKILL_FILE) {
          files.push(relative);
          if (files.length === 500) {
            truncated = pending.length > 0 || (await directory.read()) !== null;
            break outer;
          }
        }
      }
    } finally {
      await directory.close();
    }
  }
  files.sort((a, b) => a.localeCompare(b));
  if ((await containedEntry(root, path.join(dir, SKILL_FILE)))?.isFile())
    files.unshift(SKILL_FILE);
  return { entryId: skillEntryId(skill), files, truncated };
}

export async function readSkillFile(
  options: SkillStoreListOptions,
  skill: CatalogSkillRef,
  filePath: string,
): Promise<{
  entryId: string;
  content: string;
  truncated: boolean;
  binary: boolean;
}> {
  const parts = filePath.split('/');
  if (!parts.every((name) => safeFileName(name, options.platform)))
    return refuse('contained_path');
  const { root, dir } = await location(options, skill);
  const bytes = await readContained(
    root,
    path.join(dir, ...parts),
    SKILL_STORE_MAX_FILE_BYTES,
  );
  if (!bytes || !isUtf8(bytes)) return refuse('row_unreadable');
  const binary = bytes.subarray(0, 8192).includes(0);
  return {
    entryId: skillEntryId(skill),
    content: binary ? '' : bytes.toString('utf8'),
    binary,
    truncated: false,
  };
}

export function skillFrontmatter(raw: string): Record<string, unknown> {
  const source = raw.match(FRONTMATTER_RE)?.[1];
  if (!source) return {};
  if (source.length > 32768 || (source.includes('&') && source.includes('*')))
    return refuse('too_large');
  let depth = 0;
  try {
    const parsed: unknown = yaml.load(source, {
      listener(event): void {
        depth += event === 'open' ? 1 : -1;
        if (depth > 32) refuse('too_large');
      },
    });
    return isRecord(parsed) ? parsed : {};
  } catch (error) {
    rethrowRefusal(error);
    return {};
  }
}

export async function readSkillRow(
  options: SkillStoreListOptions,
  skill: CatalogSkillRef,
): Promise<{
  entryId: string;
  frontmatter: ReturnType<typeof CatalogSkillFrontmatterSchema.parse>;
  body: string;
  truncated: boolean;
}> {
  const { entryId, content, binary } = await readSkillFile(
    options,
    skill,
    SKILL_FILE,
  );
  if (binary) return refuse('row_unreadable');
  const parsed = skillFrontmatter(content);

  // IPC retains Date, binary and other non-JSON YAML values. Decline
  // whenever the wire representation would change them.
  const frontmatter = CatalogSkillFrontmatterSchema.parse(parsed);
  const match = content.match(FRONTMATTER_RE);
  return {
    entryId,
    frontmatter,
    body: match
      ? content.slice(match[0].length).replace(/^\r?\n/, '')
      : content,
    truncated: false,
  };
}
