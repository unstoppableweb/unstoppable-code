import { randomUUID } from 'node:crypto';
import {
  getGitRequestContext,
  runWithGitRequestContext,
} from '@canopy/desktop-shared/node/git-request-context';
import { logMainProcessError } from './main-process-logging';
import { withGitReadPath } from './worktree-read-availability';
import {
  parseRemoteDefaultBranch,
  selectGitDefaultBranch,
  setInvalidRemoteDefaultSink,
  type InvalidRemoteDefaultSource,
  type GitDefaultBranchFacts,
  type GitDefaultBranchHint,
  type GitDefaultBranchSelection,
} from '@canopy/core-runtime/node/git';
import {
  getGitCommonDir,
  getLocalRemoteHeadBranch,
  getRemoteDefaultBranch,
  getRemoteHeadBranch,
  getRemoteUrl,
  setLocalRemoteHeadBranch,
} from './git';
import {
  readGitDefaultBranchFreshness,
  recordGitDefaultBranch,
  type GitDefaultBranchFreshnessIdentity,
} from './git-default-branch-freshness';
import { logMainProcessWarn } from './main-process-logging';

export function logInvalidRemoteDefault(
  source: InvalidRemoteDefaultSource,
): void {
  logMainProcessWarn(
    'Suppressed a remote default branch that is not a valid branch name',
    { source },
  );
}
setInvalidRemoteDefaultSink(logInvalidRemoteDefault);

async function resolveIdentity(
  repoPath: string,
  signal?: AbortSignal,
  environment?: NodeJS.ProcessEnv,
): Promise<GitDefaultBranchFreshnessIdentity | null> {
  const [commonDir, originUrl] = await Promise.all([
    getGitCommonDir(repoPath, signal, environment).catch(() => null),
    getRemoteUrl(repoPath, signal, environment).catch(() => null),
  ]);
  return commonDir && originUrl ? { commonDir, originUrl } : null;
}

export interface DefaultBranchObservation {
  identity?: GitDefaultBranchFreshnessIdentity | null;
}

export async function readDefaultBranchHint(
  repoPath: string,
  observation: DefaultBranchObservation,
  signal?: AbortSignal,
  environment?: NodeJS.ProcessEnv,
): Promise<GitDefaultBranchHint | null> {
  const identity =
    observation.identity !== undefined
      ? observation.identity
      : await resolveIdentity(repoPath, signal, environment);
  observation.identity = identity;
  const stored = identity
    ? await readGitDefaultBranchFreshness(identity).catch(() => null)
    : null;
  return stored
    ? { defaultBranch: stored.defaultBranch, resolvedAt: stored.resolvedAt }
    : null;
}

export function createDesktopDefaultBranchFacts(
  repoPath: string,
  readHint: () => Promise<GitDefaultBranchHint | null>,
  signal?: AbortSignal,
): GitDefaultBranchFacts {
  return {
    readHint,
    readRemoteHead: () => getRemoteHeadBranch(repoPath, { signal }),
    readLocalOriginHead: () => getLocalRemoteHeadBranch(repoPath, { signal }),
    readConventional: () =>
      getRemoteDefaultBranch(repoPath, { allowNetwork: false, signal }),
  };
}

export async function applyDefaultBranchEffects(
  repoPath: string,
  selection: {
    readonly defaultBranch: string | null;
    readonly source: GitDefaultBranchSelection['source'];
  },
  observation: DefaultBranchObservation,
  resolvedAt: number,
): Promise<void> {
  if (selection.source !== 'remote' || !selection.defaultBranch) return;
  const remoteHead = parseRemoteDefaultBranch(
    selection.defaultBranch,
    'reported-default',
  );
  if (!remoteHead) return;
  const identity = observation.identity ?? (await resolveIdentity(repoPath));
  if (identity) {
    await recordGitDefaultBranch({
      identity,
      defaultBranch: remoteHead,
      resolvedAt,
    }).catch(() => undefined);
  }
  const localRemoteHead = await getLocalRemoteHeadBranch(repoPath).catch(
    () => null,
  );
  if (localRemoteHead !== remoteHead) {
    try {
      await setLocalRemoteHeadBranch(repoPath, remoteHead);
    } catch {}
  }
}

export function resolveFreshDefaultBranch(
  repoPath: string,
  options: { allowRemoteLookup?: boolean } = {},
): Promise<string | null> {
  return resolveAvailableDefaultBranch(repoPath, options);
}

async function resolveAvailableDefaultBranch(
  repoPath: string,
  options: { allowRemoteLookup?: boolean } = {},
  observation: DefaultBranchObservation = {},
): Promise<string | null> {
  return (await selectAvailableDefaultBranch(repoPath, options, observation))
    .defaultBranch;
}

async function selectAvailableDefaultBranch(
  repoPath: string,
  options: { allowRemoteLookup?: boolean },
  observation: DefaultBranchObservation,
): Promise<GitDefaultBranchSelection> {
  const now = Date.now();
  const selection = await selectGitDefaultBranch(
    createDesktopDefaultBranchFacts(repoPath, () =>
      readDefaultBranchHint(repoPath, observation),
    ),
    { now, allowRemoteLookup: options.allowRemoteLookup },
  );
  await applyDefaultBranchEffects(repoPath, selection, observation, now);
  return selection;
}

const backgroundRevalidations = new Map<string, Promise<void>>();
const repositoryRevalidations = new Map<string, Promise<boolean>>();

async function revalidateRepositoryDefaultBranch(
  repoPath: string,
): Promise<void> {
  const identity = await resolveIdentity(repoPath);
  if (!identity) {
    await resolveAvailableDefaultBranch(repoPath, {}, { identity });
    return;
  }
  const key = JSON.stringify([identity.commonDir, identity.originUrl]);
  for (
    let running = repositoryRevalidations.get(key);
    running;
    running = repositoryRevalidations.get(key)
  ) {
    if (await running) return;
  }

  const revalidation = (async (): Promise<boolean> => {
    const selection = await selectAvailableDefaultBranch(
      repoPath,
      {},
      { identity },
    );
    return (
      (selection.source === 'remote' || selection.source === 'hint') &&
      (await withGitReadPath(repoPath, false, () => Promise.resolve(true)))
    );
  })().catch((error: unknown) => {
    logMainProcessError('Default branch revalidation failed', error);
    return false;
  });
  repositoryRevalidations.set(key, revalidation);
  try {
    await revalidation;
  } finally {
    if (repositoryRevalidations.get(key) === revalidation)
      repositoryRevalidations.delete(key);
  }
}

export function revalidateDefaultBranchInBackground(repoPath: string): void {
  if (backgroundRevalidations.has(repoPath)) {
    return;
  }
  const revalidation = runWithGitRequestContext(
    {
      source: 'default-branch-revalidation',
      requestId: getGitRequestContext()?.requestId ?? randomUUID(),
    },
    () =>
      withGitReadPath(repoPath, null, () =>
        revalidateRepositoryDefaultBranch(repoPath),
      ),
  )
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      backgroundRevalidations.delete(repoPath);
    });
  backgroundRevalidations.set(repoPath, revalidation);
}
