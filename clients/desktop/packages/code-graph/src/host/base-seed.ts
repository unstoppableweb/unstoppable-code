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

export function codeGraphRepoShadowKey(canonicalRepoRoot: string): string {
  return createHash('sha256')
    .update(canonicalRepoRoot)
    .digest('hex')
    .slice(0, 16);
}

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

export function copyPublishedCodeGraphBaseForSeed(input: {
  readonly shadowDir: string;
  readonly identity: CodeGraphBaseIdentity;
  readonly destinationRootPath: string;
  readonly seedStagingDir: string;
}): Promise<CodeGraphSeedSource | null> {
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

const seedCopies = new Map<string, Set<Promise<unknown>>>();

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

export type CodeGraphBaseAcceptedRead =
  | { state: 'published'; dbPath: string; gitHead: string | null }
  | { state: 'unprepared' }
  | { state: 'unavailable' };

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

export interface CodeGraphBasePinHooks {
  readonly drainSeedCopies: typeof drainCodeGraphBaseSeedCopies;
  readonly readAccepted: typeof readAcceptedCodeGraphBase;
}

let pinHooks: CodeGraphBasePinHooks | null = null;

export function registerCodeGraphBasePinHooks(
  hooks: CodeGraphBasePinHooks,
): () => void {
  pinHooks = hooks;
  return () => {
    if (pinHooks === hooks) pinHooks = null;
  };
}

export function drainCodeGraphBaseSeedsForPin(
  shadowDir: string,
): Promise<void> {
  return pinHooks === null
    ? Promise.reject(new Error('No code graph seed drain is registered.'))
    : pinHooks.drainSeedCopies(shadowDir);
}

export function readAcceptedCodeGraphBaseForPin(input: {
  readonly shadowDir: string;
  readonly identity: CodeGraphBaseIdentity;
}): Promise<CodeGraphBaseAcceptedRead> {
  return pinHooks === null
    ? Promise.resolve({ state: 'unavailable' })
    : pinHooks.readAccepted(input);
}
