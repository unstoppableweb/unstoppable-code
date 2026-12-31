import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isSafeCapabilityPackagePath } from '@canopy/protocol/pipelines';
import { assertStoredSkillContext, getDataDir } from './host';
import {
  assertNoSymlinkBetween,
  assertSafeSkillFolderName,
  isErrnoCode,
  mkdirConfined,
  readRegularFileWithIdentity,
  recordCreatedFolder,
  resolvePackageCachePath,
  rollBackInstall,
  writeRegularFileWithIdentity,
  type InstallUndo,
  type RecordedDirectoryCreation,
  type RecordedFileWrite,
  type RecordedFolderCreation,
} from './package-materializer-fs';
import { CUSTOM_SOURCE_ID, getSkillDir, getSourceDir } from './paths';
import { runSkillMutation } from './skill-mutations';
import {
  assertNoPendingUninstall,
  assertNoUninstallRecord,
} from './skill-service';

const MAX_SUFFIX_ATTEMPTS = 100;
const ROLLBACK_TOKEN_TTL_MS = 10 * 60_000;
const MAX_ROLLBACK_TOKENS = 128;

export interface PackageMaterializeEntry {
  readonly path: string;
  readonly sha256: string;
  readonly mode: 'regular' | 'execute';
}

export interface PackageMaterializeTree {
  readonly provider: 'claude' | 'codex';
  readonly rootName: string;
  readonly entries: readonly PackageMaterializeEntry[];
}

export interface PackageMaterializeResource {
  readonly id: string;
  readonly kind: 'standalone_skill' | 'other';
  readonly displayName: string;
  readonly tree: PackageMaterializeTree | null;
}

export interface MaterializeSkillPackageInput {
  readonly packageDigest: string;
  readonly pipelineContentHash: string;
  readonly resources: readonly PackageMaterializeResource[];
  readonly expectedPrimaryHash?: string;
  readonly primarySkill: {
    readonly localName: string;
    readonly rootName: string;
  } | null;
  readonly reusableIds: readonly string[] | null;
  readonly requireNoPendingUninstall: boolean;
  readonly verifyStoredContext: boolean;
  readonly signal?: AbortSignal;
  readonly beforeCommit?: () => void;
  /**
   * Pre-verified blob bytes keyed by lowercase hex SHA-256 (CAN-9911 L5).
   * When supplied, files are copied from these verified in-memory blobs rather
   * than from `<data>/pipeline-packages/v1`, so Collection package installs on
   * core-daemon never write the legacy package cache directory.
   */
  readonly verifiedBlobs?: ReadonlyMap<string, Buffer>;
  /**
   * Called once every skill folder is reserved (still empty, so never
   * listed) and before any file is copied: the caller records each folder's
   * receipt and rechecks its authorization. A throw refuses the install and
   * the reservations are rolled back (CAN-9911).
   */
  readonly beforePublish?: (
    folders: readonly MaterializePublishFolder[],
  ) => Promise<void>;
  /**
   * Throws once the caller's deadline or cancel has passed. Checked after
   * `beforePublish`, right before the first copy, even once committed.
   */
  readonly onRollbackIncomplete?: () => void;
  readonly checkLive?: () => void;
  /**
   * CAN-9911 I-R3.4 / I-R3.5: when true, reserve the filesystem identity
   * `(dev, ino)` of every newly created skill root AND every reused skill root
   * that received added files or subfolders until the caller settles via
   * `commitMaterializedSkillPackage` or `rollbackMaterializedSkillPackage`.
   * Leave false for peer callers that never invoke `commitMaterializedSkillPackage`.
   */
  readonly trackProvisionalOwnership?: boolean;
}

/** A reserved folder the caller approves before publication. */
export interface MaterializePublishFolder {
  readonly resourceId: string;
  readonly localName: string;
  readonly created: boolean;
}

export interface MaterializedReservedFolder {
  readonly resourceId: string;
  readonly localName: string;
  readonly created: boolean;
  readonly files: Array<{ readonly path: string; readonly sha256: string }>;
}

export interface MaterializeSkillPackageResult {
  readonly supportingFileCount: number;
  readonly installedSkills: Array<{
    readonly name: string;
    readonly localName: string;
    readonly resourceId: string;
  }>;
  readonly uninstalledResourceLabels: string[];
  readonly keptLocalFiles: string[];
  /**
   * CAN-9911 (NEW-SEC-1): true when locally kept files were left out of
   * `keptLocalFiles` to fit the replayable result; the install is then
   * incomplete even when the trimmed list is empty.
   */
  readonly keptLocalFilesTruncated: boolean;
  readonly reservedFolders: MaterializedReservedFolder[];
  readonly rollbackToken: string | null;
}

export {
  removeMaterializedSkillFolderInStore,
  removeMaterializedSkillFolderInStoreUnlocked,
} from './package-materializer-fs';

/*
 * CAN-9911: the result is replayed from the operation ledger, whose outcome
 * is bounded (32,768 serialized characters, 1,000 items per collection). The
 * per-file lists are left out (the caller holds the manifest they came
 * from); kept-file paths are trimmed to the budget, and a package whose
 * fixed part cannot fit is refused before anything is written.
 */
const RESULT_BUDGET_CHARS = 28_000;
const MAX_KEPT_FILES_IN_RESULT = 500;

interface FsIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface StoredRollback {
  readonly undo: InstallUndo;
  provisionalRoots: FsIdentity[];
  readonly expiresAtMs: number;
}

const rollbackEntries = new Map<string, StoredRollback>();

function sameFsIdentity(left: FsIdentity, right: FsIdentity): boolean {
  return left.ino !== 0n && left.dev === right.dev && left.ino === right.ino;
}

/**
 * True when any active (uncommitted) tracked rollback entry owns this directory
 * by filesystem identity `(dev, ino)` — covering both newly created roots and
 * reused roots that received uncommitted supporting files or subfolders.
 */
function isProvisionalDirectoryStat(stat: FsIdentity): boolean {
  const nowMs = Date.now();
  pruneRollbackEntries(nowMs);
  for (const entry of rollbackEntries.values()) {
    if (entry.provisionalRoots.some((root) => sameFsIdentity(root, stat))) {
      return true;
    }
  }
  return false;
}

/**
 * Detaches a committed raw-writer directory (by filesystem identity `(dev, ino)`)
 * from any pending package rollback entries while holding the skill mutation
 * queue, so an earlier uncommitted package rollback cannot delete a skill that
 * a raw writer already committed (CAN-9911 I-R2.4).
 */
export async function adoptProvisionalSkillDirectoryUnlocked(
  directory: string,
): Promise<void> {
  const nowMs = Date.now();
  pruneRollbackEntries(nowMs);
  if (rollbackEntries.size === 0) return;
  let dirStat: FsIdentity;
  try {
    dirStat = await fs.lstat(directory, { bigint: true });
  } catch {
    return;
  }
  if (dirStat.ino === 0n) return;
  // Also by path: a file or subfolder nested deeper than one level, which an
  // identity check of its direct parent would miss (CAN-9911 SEC I3).
  const prefix = `${path.resolve(directory)}${path.sep}`;
  const under = (p: string): boolean => path.resolve(p).startsWith(prefix);
  for (const entry of rollbackEntries.values()) {
    entry.provisionalRoots = entry.provisionalRoots.filter(
      (root) => !sameFsIdentity(root, dirStat),
    );
    entry.undo.createdFolders = entry.undo.createdFolders.filter(
      (folder) => !sameFsIdentity(folder, dirStat),
    );
    entry.undo.createdSubfolders = entry.undo.createdSubfolders.filter(
      (dir) => !sameFsIdentity(dir, dirStat) && !under(dir.directory),
    );
    const remainingFiles: RecordedFileWrite[] = [];
    for (const file of entry.undo.writtenFiles) {
      if (under(file.file)) continue;
      try {
        const parentStat = await fs.lstat(path.dirname(file.file), {
          bigint: true,
        });
        if (sameFsIdentity(parentStat, dirStat)) continue;
      } catch {
        // Keep entry if parent cannot be inspected.
      }
      remainingFiles.push(file);
    }
    entry.undo.writtenFiles = remainingFiles;
  }
}

/**
 * CAN-9911 SEC C1: claims a raw skill folder the caller has just created
 * (exclusively, as its identity was in no listing before the write) until it
 * settles. While claimed it is provisional, so no package install reuses it;
 * its rollback removes it only while it still holds exactly the SKILL.md
 * written then, and reports an incomplete rollback otherwise. Settle with
 * {@link commitMaterializedSkillPackage} or
 * {@link rollbackMaterializedSkillPackage}.
 */
export async function claimCreatedRawSkillFolderUnlocked(
  directory: string,
): Promise<string> {
  const folder = await recordCreatedFolder(directory, ['SKILL.md']);
  const nowMs = Date.now();
  pruneRollbackEntries(nowMs);
  const token = randomUUID();
  rollbackEntries.set(token, {
    undo: { createdFolders: [folder], createdSubfolders: [], writtenFiles: [] },
    provisionalRoots: [{ dev: folder.dev, ino: folder.ino }],
    expiresAtMs: nowMs + ROLLBACK_TOKEN_TTL_MS,
  });
  return token;
}

export async function commitMaterializedSkillPackage(
  rollbackToken: string,
): Promise<void> {
  await runSkillMutation(() => {
    rollbackEntries.delete(rollbackToken);
    return Promise.resolve();
  });
}

function pruneRollbackEntries(nowMs: number): void {
  for (const [token, entry] of rollbackEntries) {
    if (entry.expiresAtMs <= nowMs) rollbackEntries.delete(token);
  }
  while (rollbackEntries.size >= MAX_ROLLBACK_TOKENS) {
    const oldest = rollbackEntries.keys().next().value;
    if (oldest === undefined) break;
    rollbackEntries.delete(oldest);
  }
}

function assertNewSkillFolderName(value: string, field: string): void {
  assertSafeSkillFolderName(value, field);
  if (value.startsWith('.')) throw new Error(`Invalid ${field}`);
}

function assertSafePackageSegment(value: string, field: string): void {
  if (
    value.length === 0 ||
    value.length > 512 ||
    value.includes('/') ||
    value.includes('\\') ||
    value === '.' ||
    value === '..' ||
    !isSafeCapabilityPackagePath(value)
  ) {
    throw new Error(`Invalid ${field}`);
  }
}

function findPrimaryResourceIds(
  resources: readonly PackageMaterializeResource[],
  contentHash: string,
  primaryRootName: string,
): Set<string> {
  const skills = resources.filter(
    (resource) => resource.kind === 'standalone_skill',
  );
  const byContent = skills.filter((resource) =>
    resource.tree?.entries.some(
      (entry) => entry.path === 'SKILL.md' && entry.sha256 === contentHash,
    ),
  );
  if (byContent.length > 0) {
    return new Set(byContent.map((resource) => resource.id));
  }
  const byName = skills.find(
    (resource) => resource.tree?.rootName === primaryRootName,
  );
  return new Set(byName ? [byName.id] : []);
}

async function skillMdMatches(
  directory: string,
  expected: { readonly sha256: string } | undefined,
): Promise<boolean> {
  if (!expected) return false;
  try {
    const read = await readRegularFileWithIdentity(
      path.join(directory, 'SKILL.md'),
    );
    return read !== null && read.sha256 === expected.sha256;
  } catch {
    return false;
  }
}

async function listedExactly(
  sourceDir: string,
  name: string,
): Promise<boolean> {
  try {
    return (await fs.readdir(sourceDir)).includes(name);
  } catch {
    return false;
  }
}

async function reserveSkillName(
  baseName: string,
  expectedSkillMd: { readonly sha256: string } | undefined,
  reusableIds?: ReadonlySet<string>,
): Promise<
  | { name: string; reused: false; created: RecordedDirectoryCreation }
  | { name: string; reused: true; stat: FsIdentity }
> {
  assertNewSkillFolderName(baseName, 'rootName');
  const sourceDir = getSourceDir(CUSTOM_SOURCE_ID);
  // Ancestors are confined from the data root before anything is created.
  await mkdirConfined(getDataDir(), sourceDir);
  for (let attempt = 0; attempt < MAX_SUFFIX_ATTEMPTS; attempt += 1) {
    const candidate = attempt === 0 ? baseName : `${baseName}-${attempt + 1}`;
    const directory = getSkillDir(CUSTOM_SOURCE_ID, candidate);
    try {
      const [created] = await mkdirConfined(sourceDir, directory, true);
      if (!created) throw new Error('Skill package folder was not created');
      return { name: candidate, reused: false, created };
    } catch (error) {
      if (isErrnoCode(error, 'EEXIST')) {
        const stat = await fs.lstat(directory, { bigint: true });
        if (
          stat.isDirectory() &&
          !isProvisionalDirectoryStat(stat) &&
          (!reusableIds ||
            reusableIds.has(`${CUSTOM_SOURCE_ID}/${candidate}`)) &&
          // CAN-9911 SEC I2: only a folder stored under exactly this name. A
          // case-insensitive volume finds `Team-Skill` for `team-skill`, which
          // the skill list never reads as this name: isolate to a suffix.
          (await listedExactly(sourceDir, candidate)) &&
          (await skillMdMatches(directory, expectedSkillMd))
        ) {
          // Reused, so no other pending install's rollback may remove it or
          // what it holds now (CAN-9911 SEC I3): the reuse keeps it.
          await adoptProvisionalSkillDirectoryUnlocked(directory);
          return { name: candidate, reused: true, stat };
        }
        continue;
      }
      throw error;
    }
  }
  throw new Error(
    `Could not install packaged skill "${baseName}": exhausted ${MAX_SUFFIX_ATTEMPTS} name-suffix attempts.`,
  );
}

/** Relative `a/b` path of `target` under `root`. */
function relativeEntry(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/');
}

async function copyTreeInto(
  cachedPackagePath: string,
  resourceId: string,
  tree: PackageMaterializeTree,
  destinationDir: string,
  options: {
    skipSkillMd: boolean;
    skipExisting?: boolean;
    /** A folder this install created: its files and subfolders go here. */
    createdFolder?: RecordedFolderCreation;
    writtenFiles?: RecordedFileWrite[];
    createdSubfolders?: RecordedDirectoryCreation[];
    /** The caller's deadline/cancel, checked before every file. */
    checkLive?: () => void;
    /** Pre-verified in-memory blobs keyed by SHA-256 hex. */
    verifiedBlobs?: ReadonlyMap<string, Buffer>;
  },
): Promise<{ copied: number; kept: string[] }> {
  assertSafePackageSegment(resourceId, 'resourceId');
  assertSafeSkillFolderName(tree.rootName, 'rootName');
  const resolvedDestination = path.resolve(destinationDir);
  const materializedRoot = path.resolve(cachedPackagePath, 'materialized');
  const treeRoot = path.resolve(
    materializedRoot,
    resourceId,
    tree.provider,
    tree.rootName,
  );
  if (!treeRoot.startsWith(`${materializedRoot}${path.sep}`)) {
    throw new Error(`Invalid resource tree root: ${resourceId}`);
  }
  // From the canonical data root: no ancestor (the package folder, `skills`,
  // the custom source folder) may be a symbolic link either.
  if (!options.verifiedBlobs) {
    await assertNoSymlinkBetween(getDataDir(), treeRoot);
  }
  await assertNoSymlinkBetween(getDataDir(), resolvedDestination);
  let copied = 0;
  const kept: string[] = [];
  const written = new Set<string>();
  for (const entry of tree.entries) {
    options.checkLive?.();
    if (options.skipSkillMd && entry.path === 'SKILL.md') continue;
    const entryPath = entry.path;
    const pathIsSafe: boolean = isSafeCapabilityPackagePath(entryPath);
    if (!pathIsSafe) {
      throw new Error(`Skill package contains an unsafe path: ${entryPath}`);
    }
    const target = path.resolve(resolvedDestination, ...entryPath.split('/'));
    if (!target.startsWith(`${resolvedDestination}${path.sep}`)) {
      throw new Error(`Skill package path escapes its folder: ${entryPath}`);
    }
    let sourceBytes: Buffer;
    if (options.verifiedBlobs) {
      const blob = options.verifiedBlobs.get(entry.sha256);
      if (
        !blob ||
        createHash('sha256').update(blob).digest('hex') !== entry.sha256
      ) {
        throw new Error(`Skill package file failed verification: ${entryPath}`);
      }
      sourceBytes = blob;
    } else {
      const sourceFile = path.resolve(treeRoot, ...entryPath.split('/'));
      if (!sourceFile.startsWith(`${treeRoot}${path.sep}`)) {
        throw new Error(`Skill package source escapes tree: ${entryPath}`);
      }
      await assertNoSymlinkBetween(treeRoot, sourceFile, true);
      const source = await readRegularFileWithIdentity(sourceFile);
      if (!source || source.sha256 !== entry.sha256) {
        throw new Error(`Skill package file failed verification: ${entryPath}`);
      }
      sourceBytes = source.bytes;
    }
    // Ancestors are confined before each missing folder is created.
    const madeDirs = await mkdirConfined(
      resolvedDestination,
      path.dirname(target),
    );
    for (const made of madeDirs) {
      if (options.createdFolder)
        options.createdFolder.subfolders.set(
          relativeEntry(resolvedDestination, made.directory),
          made,
        );
      else options.createdSubfolders?.push(made);
    }
    const mode = entry.mode === 'execute' ? 0o700 : 0o600;
    if (options.skipExisting) {
      let record: RecordedFileWrite;
      try {
        record = await writeRegularFileWithIdentity(
          target,
          sourceBytes,
          mode,
          true,
        );
      } catch (error) {
        if (!isErrnoCode(error, 'EEXIST')) throw error;
        if (written.has(target)) continue;
        const existing = await readRegularFileWithIdentity(target);
        if (!existing || !existing.bytes.equals(sourceBytes))
          kept.push(entryPath);
        continue;
      }
      written.add(target);
      // A folder this install created records its own files, also when a
      // second resource of the install fills it (CAN-9911 round 6).
      if (options.createdFolder)
        options.createdFolder.files.set(entryPath, record);
      else options.writtenFiles?.push(record);
    } else {
      const record = await writeRegularFileWithIdentity(
        target,
        sourceBytes,
        mode,
        options.createdFolder !== undefined,
      );
      written.add(target);
      if (options.createdFolder)
        options.createdFolder.files.set(entryPath, record);
      else options.writtenFiles?.push(record);
    }
    copied += 1;
  }
  return { copied, kept };
}

/** The result as the ledger can replay it, or a refusal before any write. */
function boundedResult(
  result: MaterializeSkillPackageResult,
): MaterializeSkillPackageResult {
  const fixed = { ...result, keptLocalFiles: [] };
  let used = JSON.stringify(fixed).length;
  const keptLocalFiles: string[] = [];
  for (const kept of result.keptLocalFiles) {
    const cost = JSON.stringify(kept).length + 1;
    if (
      keptLocalFiles.length >= MAX_KEPT_FILES_IN_RESULT ||
      used + cost > RESULT_BUDGET_CHARS
    )
      break;
    keptLocalFiles.push(kept);
    used += cost;
  }
  // Decided from the untrimmed list, so an emptied list never reads complete.
  const keptLocalFilesTruncated =
    result.keptLocalFilesTruncated ||
    keptLocalFiles.length < result.keptLocalFiles.length;
  return { ...fixed, keptLocalFiles, keptLocalFilesTruncated };
}

/** The largest result an install of these resources can return, kept files aside. */
function assertResultFits(input: MaterializeSkillPackageInput): void {
  const suffix = `-${MAX_SUFFIX_ATTEMPTS}`;
  const installedSkills: MaterializeSkillPackageResult['installedSkills'] = [];
  const reservedFolders: MaterializedReservedFolder[] = [];
  const uninstalledResourceLabels: string[] = [];
  for (const resource of input.resources) {
    if (resource.kind !== 'standalone_skill') {
      uninstalledResourceLabels.push(resource.displayName);
      continue;
    }
    if (!resource.tree) continue;
    const localName = `${resource.tree.rootName}${suffix}`;
    installedSkills.push({
      name: resource.tree.rootName,
      localName,
      resourceId: resource.id,
    });
    reservedFolders.push({
      resourceId: resource.id,
      localName,
      created: false,
      files: [],
    });
  }
  const worst: MaterializeSkillPackageResult = {
    supportingFileCount: 1_000_000,
    installedSkills,
    uninstalledResourceLabels,
    keptLocalFiles: [],
    keptLocalFilesTruncated: true,
    reservedFolders,
    rollbackToken: randomUUID(),
  };
  if (JSON.stringify(worst).length > RESULT_BUDGET_CHARS)
    throw new Error('Invalid package: too many resources for one install');
}

export async function materializeSkillPackageUnlocked(
  input: MaterializeSkillPackageInput,
): Promise<MaterializeSkillPackageResult> {
  if (!/^pp:v1:[A-Za-z0-9_-]{43}$/.test(input.packageDigest)) {
    throw new Error('Invalid packageDigest');
  }
  if (input.primarySkill) {
    assertNewSkillFolderName(input.primarySkill.localName, 'skillName');
    assertSafeSkillFolderName(input.primarySkill.rootName, 'primaryRootName');
  }
  // CAN-9911: the verified cache's own layout, as its writer publishes it.
  const cachedPackagePath = resolvePackageCachePath(input.packageDigest);
  const reusableIds =
    input.reusableIds !== null ? new Set(input.reusableIds) : undefined;
  const primaryResourceIds = input.primarySkill
    ? findPrimaryResourceIds(
        input.resources,
        input.pipelineContentHash,
        input.primarySkill.rootName,
      )
    : new Set<string>();

  assertResultFits(input);
  input.signal?.throwIfAborted();
  if (input.requireNoPendingUninstall) await assertNoPendingUninstall();
  else await assertNoUninstallRecord();

  if (input.primarySkill) {
    const primaryId = `${CUSTOM_SOURCE_ID}/${input.primarySkill.localName}`;
    if (reusableIds && !reusableIds.has(primaryId)) {
      let exists = false;
      try {
        await fs.lstat(
          getSkillDir(CUSTOM_SOURCE_ID, input.primarySkill.localName),
        );
        exists = true;
      } catch (error) {
        if (!isErrnoCode(error, 'ENOENT')) throw error;
      }
      if (exists) {
        throw new Error('Resource install origin cannot be replaced');
      }
    }
    if (input.verifyStoredContext) {
      await assertStoredSkillContext(
        primaryId,
        undefined,
        undefined,
        undefined,
        input.signal,
      );
    }
  }

  const undo: InstallUndo = {
    createdFolders: [],
    createdSubfolders: [],
    writtenFiles: [],
  };
  const installedSkills: MaterializeSkillPackageResult['installedSkills'] = [];
  const uninstalledResourceLabels: string[] = [];
  const keptLocalFiles: string[] = [];
  const reservedFolders: MaterializedReservedFolder[] = [];
  let supportingFileCount = 0;
  let committed = false;

  const markCommit = (): void => {
    if (committed) return;
    input.signal?.throwIfAborted();
    committed = true;
    input.beforeCommit?.();
  };

  type PrimaryCopy = {
    readonly resourceId: string;
    readonly tree: PackageMaterializeTree;
  };
  type DependencyCopy = PrimaryCopy & {
    readonly localName: string;
    readonly reused: boolean;
    readonly createdFolder: RecordedFolderCreation | undefined;
    readonly reusedStat: FsIdentity | undefined;
  };
  const primaryCopies: PrimaryCopy[] = [];
  const dependencyCopies: DependencyCopy[] = [];
  const provisionalRoots: FsIdentity[] = [];
  const addProvisionalRoot = (stat: FsIdentity): void => {
    if (
      stat.ino !== 0n &&
      !provisionalRoots.some((existing) => sameFsIdentity(existing, stat))
    ) {
      provisionalRoots.push({ dev: stat.dev, ino: stat.ino });
    }
  };
  try {
    // 1. Reserve every folder. A reserved folder is empty until step 3, so a
    //    list never shows a dependency whose receipt is not recorded yet.
    for (const resource of input.resources) {
      input.signal?.throwIfAborted();
      if (resource.kind !== 'standalone_skill') {
        uninstalledResourceLabels.push(resource.displayName);
        continue;
      }
      const tree = resource.tree;
      if (!tree) continue;
      if (input.primarySkill && primaryResourceIds.has(resource.id)) {
        primaryCopies.push({ resourceId: resource.id, tree });
        continue;
      }
      const plannedSkillMd = tree.entries.find(
        (entry) => entry.path === 'SKILL.md',
      )?.sha256;
      // A second resource with this root and the same planned SKILL.md
      // shares the folder an earlier one reserved in this install, as when
      // folders were filled as they were reserved: decided from the planned
      // hash, since a reserved folder stays empty until it is published.
      const sibling =
        plannedSkillMd === undefined
          ? undefined
          : dependencyCopies.find(
              (copy) =>
                copy.tree.rootName === tree.rootName &&
                copy.tree.entries.find((entry) => entry.path === 'SKILL.md')
                  ?.sha256 === plannedSkillMd,
            );
      if (sibling) {
        reservedFolders.push({
          resourceId: resource.id,
          localName: sibling.localName,
          created: false,
          files: [],
        });
        dependencyCopies.push({
          resourceId: resource.id,
          tree,
          localName: sibling.localName,
          reused: true,
          createdFolder: sibling.createdFolder,
          reusedStat: sibling.reusedStat,
        });
        continue;
      }
      markCommit();
      const reserved = await reserveSkillName(
        tree.rootName,
        tree.entries.find((entry) => entry.path === 'SKILL.md'),
        reusableIds,
      );
      const destination = getSkillDir(CUSTOM_SOURCE_ID, reserved.name);
      let createdFolder: RecordedFolderCreation | undefined;
      if (!reserved.reused) {
        createdFolder = {
          ...reserved.created,
          files: new Map(),
          subfolders: new Map(),
        };
        undo.createdFolders.push(createdFolder);
      } else {
        // A folder an earlier resource of this install created keeps its own
        // record, so its rollback covers what a later resource adds to it.
        createdFolder = undo.createdFolders.find(
          (folder) => folder.directory === destination,
        );
      }
      if (input.verifyStoredContext) {
        await assertStoredSkillContext(
          `${CUSTOM_SOURCE_ID}/${reserved.name}`,
          undefined,
          undefined,
          undefined,
          input.signal,
        );
      }
      // The caller rebuilds the file list from the manifest it sent.
      reservedFolders.push({
        resourceId: resource.id,
        localName: reserved.name,
        created: !reserved.reused,
        files: [],
      });
      dependencyCopies.push({
        resourceId: resource.id,
        tree,
        localName: reserved.name,
        reused: reserved.reused,
        createdFolder,
        reusedStat: reserved.reused ? reserved.stat : undefined,
      });
    }

    // 2. The caller approves publication: receipts recorded, share rechecked.
    if (input.beforePublish) {
      await input.beforePublish(
        reservedFolders.map(({ resourceId, localName, created }) => ({
          resourceId,
          localName,
          created,
        })),
      );
    }
    if (input.expectedPrimaryHash && input.primarySkill) {
      const name = input.primarySkill.localName;
      const directory = getSkillDir(CUSTOM_SOURCE_ID, name);
      await assertNoSymlinkBetween(getDataDir(), directory);
      if (
        !(await listedExactly(getSourceDir(CUSTOM_SOURCE_ID), name)) ||
        !(await skillMdMatches(directory, {
          sha256: input.expectedPrimaryHash,
        }))
      )
        throw new Error('The imported skill has changed');
    }
    input.checkLive?.();
    markCommit();

    // 3. Publish.
    for (const { resourceId, tree } of primaryCopies) {
      input.checkLive?.();
      const primaryDir = getSkillDir(
        CUSTOM_SOURCE_ID,
        input.primarySkill?.localName ?? '',
      );
      const writtenBefore = undo.writtenFiles.length;
      const subfoldersBefore = undo.createdSubfolders.length;
      const primary = await copyTreeInto(
        cachedPackagePath,
        resourceId,
        tree,
        primaryDir,
        {
          skipSkillMd: true,
          skipExisting: true,
          writtenFiles: undo.writtenFiles,
          createdSubfolders: undo.createdSubfolders,
          ...(input.checkLive && { checkLive: input.checkLive }),
          ...(input.verifiedBlobs && { verifiedBlobs: input.verifiedBlobs }),
        },
      );
      if (
        input.trackProvisionalOwnership &&
        (undo.writtenFiles.length > writtenBefore ||
          undo.createdSubfolders.length > subfoldersBefore)
      ) {
        const primaryStat = await fs
          .lstat(primaryDir, { bigint: true })
          .catch(() => null);
        if (primaryStat) addProvisionalRoot(primaryStat);
      }
      supportingFileCount += primary.copied;
      keptLocalFiles.push(
        ...primary.kept.map(
          (entryPath) => `${input.primarySkill?.localName ?? ''}/${entryPath}`,
        ),
      );
    }
    for (const dependency of dependencyCopies) {
      input.checkLive?.();
      const destination = getSkillDir(CUSTOM_SOURCE_ID, dependency.localName);
      const writtenBefore = undo.writtenFiles.length;
      const subfoldersBefore = undo.createdSubfolders.length;
      const copied = await copyTreeInto(
        cachedPackagePath,
        dependency.resourceId,
        dependency.tree,
        destination,
        {
          skipSkillMd: false,
          skipExisting: dependency.reused,
          ...(input.checkLive && { checkLive: input.checkLive }),
          ...(input.verifiedBlobs && { verifiedBlobs: input.verifiedBlobs }),
          ...(dependency.createdFolder
            ? { createdFolder: dependency.createdFolder }
            : {
                writtenFiles: undo.writtenFiles,
                createdSubfolders: undo.createdSubfolders,
              }),
        },
      );
      if (input.trackProvisionalOwnership) {
        if (dependency.createdFolder) {
          addProvisionalRoot(dependency.createdFolder);
        } else if (
          dependency.reusedStat &&
          (undo.writtenFiles.length > writtenBefore ||
            undo.createdSubfolders.length > subfoldersBefore)
        ) {
          addProvisionalRoot(dependency.reusedStat);
        }
      }
      keptLocalFiles.push(
        ...copied.kept.map(
          (entryPath) => `${dependency.localName}/${entryPath}`,
        ),
      );
      installedSkills.push({
        name: dependency.tree.rootName,
        localName: dependency.localName,
        resourceId: dependency.resourceId,
      });
    }
  } catch (error) {
    if (!(await rollBackInstall(undo).catch(() => false)))
      input.onRollbackIncomplete?.();
    throw error;
  }

  const hasUndo =
    undo.createdFolders.length > 0 ||
    undo.createdSubfolders.length > 0 ||
    undo.writtenFiles.length > 0;
  let rollbackToken: string | null = null;
  if (hasUndo) {
    const nowMs = Date.now();
    pruneRollbackEntries(nowMs);
    rollbackToken = randomUUID();
    rollbackEntries.set(rollbackToken, {
      undo,
      provisionalRoots: input.trackProvisionalOwnership ? provisionalRoots : [],
      expiresAtMs: nowMs + ROLLBACK_TOKEN_TTL_MS,
    });
  }

  return boundedResult({
    supportingFileCount,
    installedSkills,
    uninstalledResourceLabels,
    keptLocalFiles,
    keptLocalFilesTruncated: false,
    reservedFolders,
    rollbackToken,
  });
}

export async function materializeSkillPackage(
  input: MaterializeSkillPackageInput,
): Promise<MaterializeSkillPackageResult> {
  return runSkillMutation(() => materializeSkillPackageUnlocked(input));
}

export async function rollbackMaterializedSkillPackageUnlocked(
  rollbackToken: string,
  options: { signal?: AbortSignal; beforeCommit?: () => void } = {},
): Promise<{ rolledBack: boolean }> {
  options.signal?.throwIfAborted();
  pruneRollbackEntries(Date.now());
  const entry = rollbackEntries.get(rollbackToken);
  if (!entry) return { rolledBack: false };
  rollbackEntries.delete(rollbackToken);
  options.beforeCommit?.();
  return { rolledBack: await rollBackInstall(entry.undo) };
}

export async function rollbackMaterializedSkillPackage(
  rollbackToken: string,
  options: { signal?: AbortSignal; beforeCommit?: () => void } = {},
): Promise<{ rolledBack: boolean }> {
  return runSkillMutation(() =>
    rollbackMaterializedSkillPackageUnlocked(rollbackToken, options),
  );
}
