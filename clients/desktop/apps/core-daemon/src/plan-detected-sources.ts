import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type * as WorktreeRepositories from '@canopy/code-graph/host/worktree-repositories';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import { readDesktopPreferencesRecord } from '@canopy/core-runtime/node/filesystem/directory-read-preferences';
import type {
  CorePlanDetectedWriteSources,
  DetectedPlansRename,
} from '@canopy/core-runtime/node/plans/daemon-detected-plans';
import { normalizePlanDetectionPreferences } from '@canopy/core-runtime/node/preferences/domain';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  worktreeCheckoutName,
  worktreeRowFor,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  referenceRepoRoot,
  type ReferenceRepoRoot,
} from '@canopy/core-runtime/node/workspace/repo-shadow-baseline';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import type { WorkspaceConfigFile } from '@canopy/core-runtime/node/workspace/workspace-config-types';
import { worktreeDataFenceKey } from '@canopy/core-runtime/node';
import { isErrnoException } from '@canopy/core-runtime/node/type-guards';
import { readWorkspaceIndex } from '@canopy/core-runtime/node/workspace/read-formats';
import { createWorktreeDataAdmission } from '@canopy/core-runtime/node/worktree-data-admission';
import {
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  resolvePlanDetectionRules,
  type PlanDetectionRule,
  type ResolvePlanDetectionRulesInput,
} from '@canopy/protocol/plan-detection';

/*
 * What `core.plan.detected.scan` reads beside the detected-plans file
 * (CAN-9910), resolved under the data root as Electron main resolved it:
 * the preferences' rules, the workspace manifest's, and the canopy.json of
 * the reference repository (or else of the worktree's checkout); the
 * checkout and the repositories in it. Reads only: Electron main stays the
 * writer of each of these files.
 */

export interface DaemonPlanDetectedSourcesOptions {
  readonly dataRoot: string;
  readonly canopyJson: CanopyJsonSourcePort;
  readonly normalizer: WorkspaceConfigNormalizer;
  /** Whether a directory is a Git repository; false when it can't be told. */
  readonly isGitRepo: (directory: string) => Promise<boolean>;
  readonly repoRoot?: ReferenceRepoRoot;
  /** The fence's admission of one write to `key`; returns its release. */
  readonly admitKey: (key: string) => () => void;
  /** Worktrees whose data a dataCleanup hold removed. */
  readonly cleaned?: CleanedWorktreeData;
}

/**
 * How long after its dataCleanup hold lifts a worktree's data may not be
 * created again while its row is still listed. Desktop removes the row right
 * after the data, so this outlasts that step with room; a worktree restored
 * under the same ID later than this is written as before.
 */
export const CLEANED_WORKTREE_DATA_GRACE_MS = 60_000;
const CLEANED_WORKTREE_DATA_MAX = 4_096;

/**
 * The worktrees whose data was removed under a dataCleanup hold (CAN-9910).
 * Desktop lifts the hold once the data is gone and removes the worktree's
 * row after that, so a late scan in between still sees the row: it may not
 * create the file again until the row is gone or the grace ends. A scope
 * that keeps no worktree list (see {@link keepsNoWorktreeList}) never gets
 * such data created again while the daemon runs.
 */
export interface CleanedWorktreeData {
  /** The hold on this fence key lifted: its data is gone. */
  released(key: string): void;
  /** Whether this fence key's data was removed within the grace. */
  recentlyCleaned(key: string): boolean;
  /** Whether this fence key's data was removed since the daemon started. */
  wasCleaned(key: string): boolean;
}

export function createCleanedWorktreeData(
  now: () => number = () => performance.now(),
): CleanedWorktreeData {
  const cleaned = new Map<string, number>();
  return {
    released(key) {
      cleaned.delete(key);
      cleaned.set(key, now());
      if (cleaned.size > CLEANED_WORKTREE_DATA_MAX)
        for (const oldest of cleaned.keys()) {
          cleaned.delete(oldest);
          break;
        }
    },
    recentlyCleaned(key) {
      const at = cleaned.get(key);
      return at !== undefined && now() - at < CLEANED_WORKTREE_DATA_GRACE_MS;
    },
    wasCleaned: (key) => cleaned.has(key),
  };
}

/**
 * The writable detected-plan scopes that legitimately keep no worktree list:
 * a Bot's workspace and the Pipeline Editor's, app-managed under
 * `app-workspaces/<id>` while the workspace index doesn't name them. Every
 * other writable scope is a code workspace, which always keeps one (cowork,
 * chat sentinel and shared-container scopes are refused before admission).
 */
export function keepsNoWorktreeList(projectId: string): boolean {
  return isBotProjectId(projectId) || projectId === PIPELINE_EDITOR_PROJECT_ID;
}

const PREFERENCES_FILES = ['preferences.json', 'preferences.last-good.json'];

/**
 * The code-graph repository listing, loaded on first use as the daemon's
 * code-graph host loads it; a source run sees the CommonJS module's
 * exports under `default`.
 */
async function loadRepositoryListing(): Promise<
  typeof WorktreeRepositories.listCodeGraphWorktreeRepositories
> {
  const loaded: typeof WorktreeRepositories & {
    default?: typeof WorktreeRepositories;
  } = await import('@canopy/code-graph/host/worktree-repositories');
  const list =
    loaded.listCodeGraphWorktreeRepositories ??
    loaded.default?.listCodeGraphWorktreeRepositories;
  if (!list) throw new Error('The code-graph repository listing is missing.');
  return list;
}

/** A canopy.json's plan detection rules, when it has any. */
function canopyJsonRules(
  file: unknown,
): { rules?: PlanDetectionRule[] } | undefined {
  if (typeof file !== 'object' || file === null || !('planDetection' in file))
    return undefined;
  const value = file.planDetection;
  return typeof value === 'object' && value !== null ? value : undefined;
}

export function createDaemonPlanDetectedSources(
  options: DaemonPlanDetectedSourcesOptions,
): CorePlanDetectedWriteSources {
  const { dataRoot, canopyJson, normalizer } = options;
  const workspacesRoot = join(dataRoot, 'workspaces');
  const appWorkspacesRoot = join(dataRoot, 'app-workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  }).manifest();

  /** The workspace manifest, or null when it can't be read. */
  async function readConfig(
    workspaceId: string,
  ): Promise<WorkspaceConfigFile | null> {
    try {
      return normalizer.normalizeWorkspaceConfig(
        await manifests.read(workspaceId),
      ).config;
    } catch {
      return null;
    }
  }

  /** The preferences tier: the selected file's, else the defaults. */
  async function preferenceRules(): Promise<
    ResolvePlanDetectionRulesInput['global']
  > {
    for (const name of PREFERENCES_FILES) {
      let raw: string;
      try {
        raw = await readFile(join(dataRoot, name), 'utf8');
      } catch {
        continue;
      }
      const record = readDesktopPreferencesRecord(raw);
      if (record)
        return normalizePlanDetectionPreferences(record.planDetection);
    }
    return normalizePlanDetectionPreferences(undefined);
  }

  /** A canopy.json read; a throw reads as an invalid file. */
  async function readCanopyJson(
    dirPath: string,
  ): Promise<
    { kind: 'missing' | 'invalid' } | { kind: 'valid'; file: unknown }
  > {
    try {
      const verdict = await canopyJson.read(dirPath);
      return verdict.kind === 'valid'
        ? { kind: 'valid', file: verdict.file }
        : { kind: verdict.kind };
    } catch {
      return { kind: 'invalid' };
    }
  }

  function checkoutPath(
    config: WorkspaceConfigFile | null,
    workspaceId: string,
    worktreeId: string,
  ): string {
    return join(
      workspacesRoot,
      workspaceId,
      worktreeCheckoutRootOfManifest(config),
      worktreeCheckoutName(workspaceId, worktreeId),
    );
  }

  /**
   * Whether the workspace index, read now, names the workspace: `unknown`
   * when the index is there but can't be read or decoded, or when it doesn't
   * name the workspace but holds a row with no usable ID, since either may
   * still name it. Only an absent index names none.
   */
  function indexNames(projectId: string): 'named' | 'unnamed' | 'unknown' {
    let raw: string;
    try {
      raw = readFileSync(join(workspacesRoot, 'index.json'), 'utf8');
    } catch (error) {
      return isErrnoException(error) && error.code === 'ENOENT'
        ? 'unnamed'
        : 'unknown';
    }
    const index = readWorkspaceIndex(
      { state: 'present', raw },
      () => undefined,
    );
    if (index.authority === 'unreadable') return 'unknown';
    if (
      [...index.rawEntries, ...index.unreadableEntries].some(
        (entry) => entry.id === projectId,
      )
    )
      return 'named';
    // A partial index can prove a match, not an absence it can't read.
    return index.unreadableEntries.some((entry) => typeof entry.id !== 'string')
      ? 'unknown'
      : 'unnamed';
  }

  const admission = createWorktreeDataAdmission({
    admitKey: options.admitKey,
    // Before a write may create a code workspace's file, the workspace index
    // must name the workspace and its readable worktree list must name the
    // worktree. Deleting a workspace removes both, so once either is gone a
    // late scan doesn't write its data back, whether or not its directory
    // is still there; a code workspace without a readable list gets none.
    // A workspace the index names is a code workspace whatever its ID. An
    // unindexed scope that keeps no list proves itself only while its
    // app-managed directory is there, and only while the index reads: one
    // that is there but can't be read or decoded admits no create. A
    // worktree whose data a dataCleanup hold removed is gone while its row
    // is still listed, within the grace, and for good in a scope that keeps
    // no list.
    worktreeExists: ({ projectId, worktreeId }) => {
      const key = worktreeDataFenceKey(projectId, worktreeId);
      if (options.cleaned?.recentlyCleaned(key) === true) return false;
      const named = indexNames(projectId);
      // An index that can't be read proves nothing either way: no create.
      if (named === 'unknown') return false;
      if (named === 'named')
        return worktreeRowFor(projectId, worktreeId) !== undefined;
      return (
        keepsNoWorktreeList(projectId) &&
        options.cleaned?.wasCleaned(key) !== true &&
        existsSync(join(appWorkspacesRoot, projectId))
      );
    },
  });

  return {
    async rules({ projectId, worktreeId }) {
      const global = await preferenceRules();
      const config = await readConfig(projectId);
      // As main's effective config: a multi-repo workspace with a reference
      // repository takes that repository's canopy.json, and an invalid one
      // leaves the workspace tier out too. Without a reference canopy.json
      // the worktree checkout's own is read.
      let workspaceLocal = config?.planDetection;
      let reference: unknown = null;
      if (config && config.type !== 'single-repo' && config.sourceRepoPath) {
        const read = await readCanopyJson(
          await referenceRepoRoot(config.sourceRepoPath, options.repoRoot),
        );
        if (read.kind === 'invalid') workspaceLocal = undefined;
        if (read.kind === 'valid') reference = read.file;
      }
      let checkoutManifest: unknown = null;
      if (reference === null) {
        const read = await readCanopyJson(
          checkoutPath(config, projectId, worktreeId),
        );
        if (read.kind === 'valid') checkoutManifest = read.file;
      }
      const manifest =
        canopyJsonRules(reference) ?? canopyJsonRules(checkoutManifest);
      return resolvePlanDetectionRules({
        global,
        ...(workspaceLocal && { workspaceLocal }),
        ...(manifest && { canopyJson: manifest }),
      });
    },

    async checkout({ projectId, worktreeId }) {
      const config = await readConfig(projectId);
      const path = checkoutPath(config, projectId, worktreeId);
      const multiRepo = (config?.type ?? 'multi-repo') === 'multi-repo';
      try {
        const listCodeGraphWorktreeRepositories = await loadRepositoryListing();
        const repositories = await listCodeGraphWorktreeRepositories(
          path,
          { multiRepo, hasSourceRepo: multiRepo && !!config?.sourceRepoPath },
          options.isGitRepo,
        );
        return {
          path,
          repos: repositories.map((repository) => ({
            repoId: repository.repoId,
            repoPath: repository.rootPath,
          })),
        };
      } catch {
        return { path, repos: [] };
      }
    },

    admit: admission,
  };
}

/**
 * Windows antivirus and indexers briefly hold a fresh file open, so a
 * replacing rename of the detected-plans file can fail with EPERM, EBUSY or
 * EACCES there; it is retried with a linear backoff of about 2.25 seconds in
 * all, as the desktop's atomic writer retried it. Elsewhere it runs once.
 */
const WINDOWS_RENAME_RETRY_DELAYS_MS = [
  50, 100, 150, 200, 250, 300, 350, 400, 450,
] as const;

export function createDaemonDetectedPlansRename(
  os = hostOperatingSystem(),
): DetectedPlansRename {
  const retryDelaysMs = os === 'win32' ? WINDOWS_RENAME_RETRY_DELAYS_MS : [];
  return (from, to, beforeRetry) =>
    renameWithRetry(from, to, { retryDelaysMs, beforeRetry });
}
