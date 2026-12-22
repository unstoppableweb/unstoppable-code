import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { WorktreeRootLookup } from '@canopy/core-runtime/node';
import type {
  GitChildEnvironment,
  GitRepositoryReader,
  GitRepositoryWritePort,
} from '@canopy/core-runtime/node/git';
import {
  createWorktreeRemovalCoordinator,
  type WorktreeRemovalCoordinator,
} from '@canopy/core-runtime/node/git/safe-worktree-removal';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import type {
  PreparedWorkspaceSourceRepo,
  SourceRepoLocalizedRepository,
} from '@canopy/core-runtime/node/w5/workspace-metadata/source-repo-init';
import type { W5HostedSourceRepoInitReach } from '@canopy/core-runtime/node/w5/workspace-metadata/source-repo-init-module';
import {
  repairWorkspaceRoot,
  validateWorkspaceRoot,
  workspaceRootRepairManifest,
} from '@canopy/core-runtime/node/workspace/root-files';
import { nodeWorkspaceRootFiles } from '@canopy/core-runtime/node/workspace/root-files-node';
import type {
  HookAction,
  HookOverrides,
  WorkspaceConfigFile,
} from '@canopy/core-runtime/node/workspace/workspace-config-types';
import type {
  CanopyJsonValue,
  CoreWorkspaceSourceRepoInitializeResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonRepairProjectConfig,
  desktopSharedCanopyJsonWriter,
  desktopSharedConfigFileName,
  desktopSharedHookNormalizer,
  desktopSharedWorkspaceConfigNormalizer,
} from './canopy-json-source';

const INITIAL_COMMIT_MESSAGE = 'Initialize project source repo';
const GIT_TIMEOUT_MS = 30_000;
const WORKSPACE_ROOT_RESTORE_SKIP = new Set<string>([
  '.git',
  '.gitignore',
  'AGENTS.md',
  'canopy.json',
  'CLAUDE.md',
]);

export interface DaemonSourceRepoInitInputs {
  readonly dataRoot: string;
  readonly platform: NodeJS.Platform;
  readonly brandId: string;
  readonly brandDisplayName?: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly envPrefixes?: readonly string[];
  readonly worktreeRemoval?: WorktreeRemovalCoordinator;
  /**
   * Matches Electron main's `pipelineHookBindingsEnabled()`
   * (`= organizationProjectsAvailable()`). When false, `executionContext`
   * stays in `canopy.json` and is not split into local overlays.
   */
  readonly pipelineHookBindingsEnabled: () => boolean;
  readonly git: GitRepositoryReader;
  readonly writes: GitRepositoryWritePort;
  readonly selectGitExecutable: (signal: AbortSignal) => Promise<string>;
  readonly lookupWorktreeRoot: WorktreeRootLookup<string | undefined>;
  readonly resolveReferenceRepoPath: (
    sourceRepoPath: string,
    environment?: GitChildEnvironment,
  ) => Promise<string>;
}

async function folderExists(path: string): Promise<boolean> {
  try {
    const entry = await stat(path);
    if (entry.isDirectory()) await readdir(path);
    else await access(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function sanitizeSourceRepoName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'workspace';
  const cleaned = basename(
    trimmed
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, ''),
  );
  return cleaned.length > 0 ? cleaned : 'workspace';
}

async function reserveAvailableRepoPath(
  baseDir: string,
  preferredName: string,
): Promise<string> {
  await mkdir(baseDir, { recursive: true });
  for (let suffix = 1; ; suffix += 1) {
    const candidate = join(
      baseDir,
      suffix === 1 ? preferredName : `${preferredName}-${suffix}`,
    );
    try {
      await mkdir(candidate);
      return candidate;
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        Reflect.get(error, 'code') !== 'EEXIST'
      )
        throw error;
    }
  }
}

function hasLocalOnlyPluginState(action: HookAction): boolean {
  if (action.type !== 'chat') return false;
  return (
    action.pluginSelections !== undefined ||
    action.localPluginSelectionOverlay === true ||
    action.localPluginSelectionOverlayKey !== undefined ||
    action.promptReferences?.some(
      (reference) =>
        reference.kind === 'plugin' && reference.plugin.kind === 'installed',
    ) === true
  );
}

function portableHookActions(
  actions: HookAction[],
  pipelineHookBindingsEnabled: boolean,
): {
  readonly actions: HookAction[];
  readonly strippedLocalSelections: boolean;
} {
  let strippedLocalSelections = false;
  const next = actions.map((action) => {
    const copy: HookAction = { ...action };
    if (
      (copy.type === 'pipeline' || copy.type === 'chat') &&
      pipelineHookBindingsEnabled
    ) {
      delete copy.executionContext;
      delete copy.localExecutionContextOverlay;
    }
    if (!hasLocalOnlyPluginState(copy)) return copy;
    strippedLocalSelections = true;
    if (copy.type === 'chat') {
      delete copy.pluginSelections;
      delete copy.localPluginSelectionOverlay;
      delete copy.localPluginSelectionOverlayKey;
      if (copy.promptReferences) {
        const filtered = copy.promptReferences.filter(
          (reference) =>
            reference.kind !== 'plugin' ||
            reference.plugin.kind !== 'installed',
        );
        if (filtered.length > 0) copy.promptReferences = filtered;
        else delete copy.promptReferences;
      }
    }
    return copy;
  });
  return { actions: next, strippedLocalSelections };
}

function localHookOverlays(
  hooks: WorkspaceConfigFile['hooks'],
  pipelineHookBindingsEnabled: boolean,
): HookOverrides | undefined {
  const normalized = desktopSharedHookNormalizer(hooks);
  if (!normalized) return undefined;
  const overlays: HookOverrides = {};
  for (const [triggerName, actions] of Object.entries(normalized)) {
    if (actions === null) {
      overlays[triggerName] = null;
      continue;
    }
    if (!Array.isArray(actions)) continue;
    const actionOverlays: HookAction[] = [];
    for (const action of actions) {
      if (
        action.type === 'pipeline' &&
        action.executionContext !== undefined &&
        pipelineHookBindingsEnabled
      ) {
        actionOverlays.push({
          type: 'pipeline',
          source: action.source,
          id: action.id,
          executionContext: action.executionContext,
          localExecutionContextOverlay: true,
        });
        continue;
      }
      if (action.type !== 'chat') continue;
      const hasExecution =
        action.executionContext !== undefined && pipelineHookBindingsEnabled;
      const hasLocalPlugins = hasLocalOnlyPluginState(action);
      if (!hasExecution && !hasLocalPlugins) continue;
      actionOverlays.push({
        type: 'chat',
        prompt: action.prompt,
        ...(hasExecution
          ? {
              executionContext: action.executionContext,
              localExecutionContextOverlay: true as const,
            }
          : {}),
        ...(hasLocalPlugins
          ? {
              localPluginSelectionOverlay: true as const,
              localPluginSelectionOverlayKey: `chat:${action.prompt.trim()}`,
            }
          : {}),
        ...(action.pluginSelections
          ? { pluginSelections: action.pluginSelections }
          : {}),
        ...(action.promptReferences
          ? { promptReferences: action.promptReferences }
          : {}),
      });
    }
    if (actionOverlays.length > 0) overlays[triggerName] = actionOverlays;
  }
  return Object.keys(overlays).length > 0 ? overlays : undefined;
}

function normalizeManifestHooks(
  hooks: WorkspaceConfigFile['hooks'],
  warnings: CoreWorkspaceSourceRepoInitializeResult['warnings'],
  pipelineHookBindingsEnabled: boolean,
  repoContext?: { readonly id: string; readonly name: string },
): Record<string, unknown> | undefined {
  const normalized = desktopSharedHookNormalizer(hooks);
  if (!normalized) return undefined;
  const next: Record<string, unknown> = {};
  let strippedLocalSelections = false;
  for (const [triggerName, actions] of Object.entries(normalized)) {
    if (actions === null) {
      if (repoContext) next[triggerName] = null;
      continue;
    }
    if (!Array.isArray(actions)) continue;
    const portable = portableHookActions(actions, pipelineHookBindingsEnabled);
    next[triggerName] = portable.actions;
    strippedLocalSelections ||= portable.strippedLocalSelections;
  }
  if (strippedLocalSelections) {
    warnings.push(
      repoContext
        ? {
            code: 'local-hook-plugin-selections',
            repoId: repoContext.id,
            repoName: repoContext.name,
            message: `${repoContext.name} hook plugin selections and installed mentions remain local and were omitted from canopy.json.`,
          }
        : {
            code: 'local-hook-plugin-selections',
            message:
              'Local hook plugin selections and installed mentions remain in project settings and were omitted from canopy.json.',
          },
    );
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function filterManifestScripts(
  scripts: WorkspaceConfigFile['scripts'],
): Record<string, unknown> | undefined {
  if (!scripts) return undefined;
  const entries = Object.entries(scripts).filter(
    ([, value]) => value !== null && value !== undefined,
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function runGitExec(
  gitExecutable: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  return new Promise((resolveRun, reject) => {
    execFile(
      gitExecutable,
      [...args],
      {
        cwd,
        env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || error.message).trim();
          reject(new Error(detail || `git ${args[0] ?? ''} failed`));
        } else {
          resolveRun(String(stdout).trim());
        }
      },
    );
  });
}

function toCanopyJsonRecord(
  value: Record<string, unknown>,
): Record<string, CanopyJsonValue> {
  const parsed: unknown = JSON.parse(JSON.stringify(value));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return {};
  return parsed as Record<string, CanopyJsonValue>;
}

export function createDaemonSourceRepoInitReach(
  inputs: DaemonSourceRepoInitInputs,
): W5HostedSourceRepoInitReach {
  const worktreeRemoval =
    inputs.worktreeRemoval ??
    createWorktreeRemovalCoordinator({
      platform: inputs.platform,
      env: inputs.environment,
      ...(inputs.envPrefixes !== undefined
        ? { envPrefixes: inputs.envPrefixes }
        : {}),
    });
  const rootFiles = nodeWorkspaceRootFiles<Record<string, unknown>>(
    {
      configFileName: (root) => desktopSharedConfigFileName(root),
      readConfig: (root) => daemonRepairProjectConfig.read(root),
      writeConfig: (root, manifest) =>
        desktopSharedCanopyJsonWriter.write(root, manifest),
    },
    inputs.platform,
  );
  const worktreeReaders = createW5RecordImageReaders({
    root: () => join(inputs.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  });

  const gitEnvironment = (
    context: CanopyHandlerContext,
  ): Readonly<Record<string, string | undefined>> => ({
    ...inputs.environment,
    ...(context.execution?.childEnvironment ?? {}),
    GIT_TERMINAL_PROMPT: '0',
  });

  async function readOriginUrl(
    repoPath: string,
    context: CanopyHandlerContext,
  ): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GIT_TIMEOUT_MS);
    timer.unref?.();
    try {
      const result = await inputs.git.read({ kind: 'origin-url' }, repoPath, {
        signal: controller.signal,
        environment: context.execution?.childEnvironment,
      });
      const url = result.trim();
      return url.length > 0 ? url : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function isGitRepoDir(
    directory: string,
    context: CanopyHandlerContext,
  ): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GIT_TIMEOUT_MS);
    timer.unref?.();
    try {
      const result = await inputs.git.read(
        { kind: 'inside-work-tree' },
        directory,
        {
          signal: controller.signal,
          environment: context.execution?.childEnvironment,
        },
      );
      return result.trim() === 'true';
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    sourceChanges: {
      lookupRoot: async (workspaceId, worktreeId) =>
        inputs.lookupWorktreeRoot(workspaceId, worktreeId),
      config: daemonRepairProjectConfig,
      isInvalidPrimaryConfig: (root, error) =>
        error instanceof Error &&
        error.message.startsWith(
          `${join(root, desktopSharedConfigFileName(root))}:`,
        ),
      normalizeHooks: desktopSharedHookNormalizer,
    },
    normalizeWorkspaceConfig: (read) =>
      desktopSharedWorkspaceConfigNormalizer.normalizeWorkspaceConfig(read),
    prepareSourceRepo: async (
      request,
      context,
    ): Promise<PreparedWorkspaceSourceRepo> => {
      const bindingsEnabled = inputs.pipelineHookBindingsEnabled();
      const warnings: CoreWorkspaceSourceRepoInitializeResult['warnings'] = [];
      const manifestRepos: Record<string, unknown>[] = [];
      const localizedRepos: SourceRepoLocalizedRepository[] = [];

      for (const repo of request.localConfig.repos) {
        const remoteUrl = await readOriginUrl(repo.repoPath, context);
        if (remoteUrl) {
          const repoHooks = normalizeManifestHooks(
            repo.hooks,
            warnings,
            bindingsEnabled,
            {
              id: repo.id,
              name: repo.name,
            },
          );
          const repoOverlays = localHookOverlays(repo.hooks, bindingsEnabled);
          manifestRepos.push({
            id: repo.id,
            name: repo.name,
            url: remoteUrl,
            ...(repo.scripts ? { scripts: repo.scripts } : {}),
            ...(repoHooks ? { hooks: repoHooks } : {}),
          });
          localizedRepos.push({
            id: repo.id,
            source: 'manifest',
            manifestUrl: remoteUrl,
            ...(repoOverlays !== undefined ? { hooks: repoOverlays } : {}),
          });
        } else {
          warnings.push({
            code: 'missing-remote',
            repoId: repo.id,
            repoName: repo.name,
            message: `${repo.name} has no origin remote and remains local-only`,
          });
          localizedRepos.push({
            id: repo.id,
            source: 'local',
          });
        }
      }

      const manifestScripts = filterManifestScripts(
        request.localConfig.scripts,
      );
      const manifestHooks = normalizeManifestHooks(
        request.localConfig.hooks,
        warnings,
        bindingsEnabled,
      );
      const manifestObj: Record<string, unknown> = {
        version: 1,
        ...(manifestScripts ? { scripts: manifestScripts } : {}),
        ...(manifestHooks ? { hooks: manifestHooks } : {}),
        repos: manifestRepos,
      };

      const preferredName = sanitizeSourceRepoName(
        request.repoName ?? request.workspaceName,
      );
      const sourceRepoPath = await reserveAvailableRepoPath(
        join(inputs.dataRoot, 'repos'),
        preferredName,
      );
      const gitExe = await inputs.selectGitExecutable(context.signal);
      const env = gitEnvironment(context);

      await runGitExec(gitExe, ['init'], sourceRepoPath, env);
      const workspaceDir = join(
        inputs.dataRoot,
        'workspaces',
        request.workspaceId,
      );
      await rootFiles.writeRootFiles(
        sourceRepoPath,
        manifestObj,
        true,
        workspaceDir,
      );
      await runGitExec(gitExe, ['add', '-A'], sourceRepoPath, env);
      const authorName = inputs.brandDisplayName?.trim() || inputs.brandId;
      const authorEmail = `${inputs.brandId}@local.invalid`;
      await runGitExec(
        gitExe,
        [
          '-c',
          `user.name=${authorName}`,
          '-c',
          `user.email=${authorEmail}`,
          'commit',
          '-m',
          INITIAL_COMMIT_MESSAGE,
        ],
        sourceRepoPath,
        env,
      );

      const workspaceHookOverlays = localHookOverlays(
        request.localConfig.hooks,
        bindingsEnabled,
      );
      return {
        sourceRepoPath,
        manifest: toCanopyJsonRecord(manifestObj),
        localizedRepos,
        ...(workspaceHookOverlays !== undefined
          ? { workspaceHookOverlays }
          : {}),
        warnings,
      };
    },
    repairExistingRootWorktrees: async (
      workspaceId,
      sourceRepoPath,
      context,
    ) => {
      const referenceRepoPath = await inputs.resolveReferenceRepoPath(
        sourceRepoPath,
        context.execution?.childEnvironment,
      );
      const listRead = await worktreeReaders
        .worktrees((row) => row)
        .read(workspaceId)
        .catch(() => null);
      const worktrees =
        listRead && listRead.authority === 'ok' ? listRead.worktrees : [];
      if (worktrees.length === 0) return;

      const failures: string[] = [];
      for (const worktree of worktrees) {
        const worktreeId = worktree.uuid;
        const worktreeRoot = await inputs.lookupWorktreeRoot(
          workspaceId,
          worktreeId,
        );
        if (!worktreeRoot || !(await folderExists(worktreeRoot))) continue;
        const branchName = worktree.branchName.trim() || worktreeId;
        try {
          if (await isGitRepoDir(worktreeRoot, context)) {
            const existingIssues = await validateWorkspaceRoot(
              rootFiles,
              worktreeRoot,
            );
            if (!existingIssues.some((issue) => issue.blocking)) continue;
            const issues = await repairWorkspaceRoot<Record<string, unknown>>(
              {
                ...rootFiles,
                readSettings: () =>
                  Promise.resolve({
                    sourceRepoPath,
                    repairManifest: workspaceRootRepairManifest([]),
                  }),
                resolveReferenceRepoPath: () =>
                  Promise.resolve(referenceRepoPath),
                readReferenceManifest: (refPath) =>
                  daemonRepairProjectConfig.read(refPath).catch(() => null),
              },
              worktreeRoot,
              true,
            );
            const blocking = issues.filter((issue) => issue.blocking);
            if (blocking.length > 0)
              throw new Error(blocking.map((i) => i.message).join('; '));
            continue;
          }

          // Shelve non-git root entries, attach worktree, restore entries.
          const entries = await readdir(worktreeRoot, { withFileTypes: true });
          let shelvedDir: string | null = null;
          if (entries.length > 0) {
            shelvedDir = join(
              dirname(worktreeRoot),
              `.${basename(worktreeRoot)}-root-repair`,
            );
            await rm(shelvedDir, { recursive: true, force: true });
            await mkdir(shelvedDir, { recursive: true });
            for (const entry of entries) {
              await rename(
                join(worktreeRoot, entry.name),
                join(shelvedDir, entry.name),
              );
            }
          }
          await rm(worktreeRoot, { recursive: true, force: true });

          try {
            const addResult = await inputs.writes.run(
              {
                kind: 'worktree-add',
                path: worktreeRoot,
                branch: branchName,
                create: true,
                startPoint: null,
              },
              referenceRepoPath,
              context.execution?.childEnvironment,
              new AbortController().signal,
            );
            if (addResult.exitCode !== 0) {
              // Retry checking out existing branch when creation collided.
              const retryExisting = await inputs.writes.run(
                {
                  kind: 'worktree-add',
                  path: worktreeRoot,
                  branch: branchName,
                  create: false,
                  startPoint: null,
                },
                referenceRepoPath,
                context.execution?.childEnvironment,
                new AbortController().signal,
              );
              if (retryExisting.exitCode !== 0)
                throw new Error(
                  `Failed to attach root worktree for branch ${branchName}`,
                );
            }
            if (shelvedDir && (await folderExists(shelvedDir))) {
              const shelved = await readdir(shelvedDir, {
                withFileTypes: true,
              });
              for (const entry of shelved) {
                if (WORKSPACE_ROOT_RESTORE_SKIP.has(entry.name)) continue;
                const target = join(worktreeRoot, entry.name);
                if (await folderExists(target)) continue;
                await rename(join(shelvedDir, entry.name), target);
              }
              await rm(shelvedDir, { recursive: true, force: true });
            }
          } catch (error) {
            if (await folderExists(worktreeRoot)) {
              await worktreeRemoval
                .removeWorktreeCheckout({
                  repoPath: referenceRepoPath,
                  checkoutPath: worktreeRoot,
                  parentSignal: context.signal,
                  fallbackRemoveOnFailure: true,
                  runWorktreeRemove: (repo, target, signal) =>
                    inputs.writes.run(
                      { kind: 'worktree-remove', path: target },
                      repo,
                      context.execution?.childEnvironment,
                      signal,
                    ),
                  pruneWorktrees: (repo, signal) =>
                    inputs.writes.run(
                      { kind: 'worktree-prune' },
                      repo,
                      context.execution?.childEnvironment,
                      signal,
                    ),
                })
                .catch(() => undefined);
            }
            if (shelvedDir && (await folderExists(shelvedDir))) {
              await mkdir(worktreeRoot, { recursive: true });
              const shelved = await readdir(shelvedDir, {
                withFileTypes: true,
              });
              for (const entry of shelved) {
                await rename(
                  join(shelvedDir, entry.name),
                  join(worktreeRoot, entry.name),
                );
              }
              await rm(shelvedDir, { recursive: true, force: true });
            }
            throw error;
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          failures.push(`${worktreeId}: ${detail}`);
        }
      }

      if (failures.length > 0)
        throw new Error(
          `Failed to repair ${failures.length} project root worktrees:\n${failures.join('\n')}`,
        );
    },
  };
}
