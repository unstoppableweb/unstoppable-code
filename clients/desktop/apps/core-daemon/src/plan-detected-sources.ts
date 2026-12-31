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

export interface DaemonPlanDetectedSourcesOptions {
  readonly dataRoot: string;
  readonly canopyJson: CanopyJsonSourcePort;
  readonly normalizer: WorkspaceConfigNormalizer;
  readonly isGitRepo: (directory: string) => Promise<boolean>;
  readonly repoRoot?: ReferenceRepoRoot;
  readonly admitKey: (key: string) => () => void;
  readonly cleaned?: CleanedWorktreeData;
}

export const CLEANED_WORKTREE_DATA_GRACE_MS = 60_000;
const CLEANED_WORKTREE_DATA_MAX = 4_096;

export interface CleanedWorktreeData {
  released(key: string): void;
  recentlyCleaned(key: string): boolean;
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

export function keepsNoWorktreeList(projectId: string): boolean {
  return isBotProjectId(projectId) || projectId === PIPELINE_EDITOR_PROJECT_ID;
}

const PREFERENCES_FILES = ['preferences.json', 'preferences.last-good.json'];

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
    return index.unreadableEntries.some((entry) => typeof entry.id !== 'string')
      ? 'unknown'
      : 'unnamed';
  }

  const admission = createWorktreeDataAdmission({
    admitKey: options.admitKey,
    worktreeExists: ({ projectId, worktreeId }) => {
      const key = worktreeDataFenceKey(projectId, worktreeId);
      if (options.cleaned?.recentlyCleaned(key) === true) return false;
      const named = indexNames(projectId);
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
