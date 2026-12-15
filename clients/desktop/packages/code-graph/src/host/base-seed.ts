import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import * as path from 'node:path';
import {
  codeGraphBaseVariantHash,
  getCodeGraphBaseVariantDir,
  readPublishedCodeGraphBase,
  type CodeGraphBaseIdentity,
  type CodeGraphSeedSource,
} from '../base-graph';

/** The repo shadow directory name for a canonical repository root (desktop `getRepoShadowDir`). */
export function codeGraphRepoShadowKey(canonicalRepoRoot: string): string {
  return createHash('sha256')
    .update(canonicalRepoRoot)
    .digest('hex')
    .slice(0, 16);
}

/** `<dataRoot>/repo-shadows/<key>`: where a repository's published bases live. */
export function codeGraphRepoShadowDir(
  dataRoot: string,
  canonicalRepoRoot: string,
): string {
  return path.join(
    dataRoot,
    'repo-shadows',
    codeGraphRepoShadowKey(canonicalRepoRoot),
  );
}

/**
 * The build scheduler key of a repository's workspace base graph (desktop
 * `codeGraphBaseRunnerKey`): its repo shadow and variant, never a path.
 */
export function codeGraphBaseBuildKey(
  canonicalRepoRoot: string,
  identity: Pick<
    CodeGraphBaseIdentity,
    'repoId' | 'customLanguagesFingerprint'
  >,
): string {
  const scoped = createHash('sha256')
    .update(
      `${codeGraphRepoShadowKey(canonicalRepoRoot)}\0${codeGraphBaseVariantHash(identity)}`,
    )
    .digest('hex')
    .slice(0, 32);
  return `base:${scoped}`;
}

/**
 * The current compatible published base's database and Git head, read from
 * its manifest only, or null when none is published. Takes no lock, as
 * {@link copyPublishedCodeGraphBaseForSeed} (CAN-5621).
 */
export async function readPublishedCodeGraphBaseHead(input: {
  readonly shadowDir: string;
  readonly identity: CodeGraphBaseIdentity;
}): Promise<{ dbPath: string; gitHead: string | null } | null> {
  const published = await readPublishedCodeGraphBase({
    variantDir: getCodeGraphBaseVariantDir(input.shadowDir, input.identity),
    identity: input.identity,
    validation: 'manifest-only',
  });
  return (
    published && {
      dbPath: published.dbPath,
      gitHead: published.manifest.gitHead,
    }
  );
}

/**
 * Copies the current compatible published base for one repository into
 * `seedStagingDir`, or answers null when none is published. Validates the
 * manifest only (identity, schema, extractor, custom-languages fingerprint,
 * file present); the build host validates the copied database before it
 * fuses it. Takes no lock: Electron main holds its variant lock around this
 * call; the daemon relies on generations being immutable (CAN-5626).
 */
export function copyPublishedCodeGraphBaseForSeed(input: {
  readonly shadowDir: string;
  readonly identity: CodeGraphBaseIdentity;
  readonly destinationRootPath: string;
  readonly seedStagingDir: string;
}): Promise<CodeGraphSeedSource | null> {
  // Tracked from the call on, so a drain that starts after it waits for it.
  const copy = copySeed(input);
  let copies = seedCopies.get(input.shadowDir);
  if (copies === undefined)
    seedCopies.set(input.shadowDir, (copies = new Set()));
  const tracked = copies;
  tracked.add(copy);
  const settle = (): void => {
    tracked.delete(copy);
    if (tracked.size === 0 && seedCopies.get(input.shadowDir) === tracked)
      seedCopies.delete(input.shadowDir);
  };
  copy.then(settle, settle);
  return copy;
}

async function copySeed(
  input: Parameters<typeof copyPublishedCodeGraphBaseForSeed>[0],
): Promise<CodeGraphSeedSource | null> {
  const published = await readPublishedCodeGraphBase({
    variantDir: getCodeGraphBaseVariantDir(input.shadowDir, input.identity),
    identity: input.identity,
    validation: 'manifest-only',
  });
  if (published === null) {
    return null;
  }
  await mkdir(input.seedStagingDir, { recursive: true });
  const copiedPath = path.join(
    input.seedStagingDir,
    `${createHash('sha256').update(input.identity.repoId).digest('hex').slice(0, 16)}-${randomUUID()}.db`,
  );
  try {
    // Generations reach 1–1.6 GB; clone where the filesystem supports it.
    await copyFile(published.dbPath, copiedPath, fsConstants.COPYFILE_FICLONE);
  } catch (error) {
    await rm(copiedPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return {
    dbPath: copiedPath,
    repoId: input.identity.repoId,
    canonicalRepoRoot: input.identity.canonicalRepoRoot,
    destinationRootPath: input.destinationRootPath,
    generationId: published.manifest.generationId,
    gitHead: published.manifest.gitHead,
    completedBuildAt: Date.parse(published.manifest.publishedAt),
  };
}

/** This process's seed copies in flight, by the repo shadow they copy out of. */
const seedCopies = new Map<string, Set<Promise<unknown>>>();

/**
 * Resolves once every seed copy out of `shadowDir` that this process started
 * has settled: copied, failed or cancelled, including copies that start while
 * it waits. A repo-shadow pin awaits it before it is taken (CAN-4738).
 */
export async function drainCodeGraphBaseSeedCopies(
  shadowDir: string,
): Promise<void> {
  for (
    let copies = seedCopies.get(shadowDir);
    copies !== undefined;
    copies = seedCopies.get(shadowDir)
  )
    await Promise.allSettled(copies);
}

/**
 * A repository's accepted workspace base: its current compatible published
 * generation, `unprepared` when none is published, or `unavailable` when it
 * could not be read. Never builds.
 */
export type CodeGraphBaseAcceptedRead =
  | { state: 'published'; dbPath: string; gitHead: string | null }
  | { state: 'unprepared' }
  | { state: 'unavailable' };

/** Reads one repo shadow variant's accepted base from disk (CAN-4738). */
export async function readAcceptedCodeGraphBase(input: {
  readonly shadowDir: string;
  readonly identity: CodeGraphBaseIdentity;
}): Promise<CodeGraphBaseAcceptedRead> {
  try {
    const published = await readPublishedCodeGraphBaseHead(input);
    return published === null
      ? { state: 'unprepared' }
      : { state: 'published', ...published };
  } catch {
    return { state: 'unavailable' };
  }
}

/** The hooks a repo-shadow pin calls, as a process registers them (CAN-4738). */
export interface CodeGraphBasePinHooks {
  readonly drainSeedCopies: typeof drainCodeGraphBaseSeedCopies;
  readonly readAccepted: typeof readAcceptedCodeGraphBase;
}

let pinHooks: CodeGraphBasePinHooks | null = null;

/** Registers this process's pin hooks; the returned function unregisters them. */
export function registerCodeGraphBasePinHooks(
  hooks: CodeGraphBasePinHooks,
): () => void {
  pinHooks = hooks;
  return () => {
    if (pinHooks === hooks) pinHooks = null;
  };
}

/**
 * Pin entry: drains `shadowDir`'s seed copies through the registered hook.
 * Rejects, so the pin is denied, when no hook is registered.
 */
export function drainCodeGraphBaseSeedsForPin(
  shadowDir: string,
): Promise<void> {
  return pinHooks === null
    ? Promise.reject(new Error('No code graph seed drain is registered.'))
    : pinHooks.drainSeedCopies(shadowDir);
}

/**
 * Pin entry: the accepted base through the registered hook, or `unavailable`
 * when no hook is registered.
 */
export function readAcceptedCodeGraphBaseForPin(input: {
  readonly shadowDir: string;
  readonly identity: CodeGraphBaseIdentity;
}): Promise<CodeGraphBaseAcceptedRead> {
  return pinHooks === null
    ? Promise.resolve({ state: 'unavailable' })
    : pinHooks.readAccepted(input);
}
