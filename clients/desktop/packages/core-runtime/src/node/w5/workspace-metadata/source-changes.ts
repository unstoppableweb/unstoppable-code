import {
  CoreWorkspaceSourceChangesApplyResultSchema,
  WorkspaceSourceChangeSelectionSchema,
  type CoreWorkspaceSourceChangesApplyParams,
  type CoreWorkspaceSourceChangesApplyResult,
} from '@canopy/protocol/canopy-core';
import {
  normalizeShareablePluginRef,
  getShareablePluginRefKey,
} from '@canopy/protocol/plugins';
import { remoteUrlsMatch } from '@canopy/protocol/repository-remote-url';
import {
  isScriptDefinition,
  normalizeScriptInputMap,
  type ScriptInputMap,
} from '@canopy/protocol/scripts';
import { isProjectStartPage } from '@canopy/protocol/start-page';
import type { CanopyHandlerContext } from '../../../runtime/types';
import { validateId } from '../../identifiers';
import { NODE_INSTRUCTION_FILE_READS } from '../../workspace/daemon-workspace-instructions';
import {
  resolveOptionalProjectInstructionFile,
  writeProjectInstructionFile,
} from '../../workspace/instruction-files';
import {
  readRegularFile,
  writeRegularFile,
} from '../../workspace/regular-file-io';
import { CoreLifecycleRefusedError } from '../../workspace/source-composition-wire-errors';
import type {
  WorkspaceConfigFile,
  HookOverrides,
} from '../../workspace/workspace-config-types';
import { applyProjectInstructionsChange } from '../../workspace/workspace-instructions';
import { isJsonObject } from '../file-store';
import { projectW5HostPathFingerprint } from '../host-path-fingerprint';
import {
  createW5CompositionLocks,
  type W5CompositionPaths,
} from '../composition-operation';
import type { W5KeyedOperationRunner } from '../keyed-operation';
import type { W5CommitLogFileStore } from '../commit-log-file-store';
import { createW5ExpectedRevisionCheck } from '../boundary-operation';
import { createW5RecordImageReaders } from '../record-image-repositories';
import type { WorkspaceManifestRepository } from '../workspace-manifest-repository';
import type { WorkspaceIndexRepository } from '../workspace-index-repository';
import {
  syncSourceChangeRepoBindings,
  type SourceChangeBindingsDecision,
} from './source-change-bindings';
import { w5DaemonReceiptCaller } from './receipt-caller';
import type { W5HostedSourceRepoInitModuleOptions } from './source-repo-init-module';
import type { W5CanopyJsonWritePort } from './type-convert';

type Input = CoreWorkspaceSourceChangesApplyParams;
export interface SourceChangeReach {
  lookupRoot(
    workspaceId: string,
    worktreeId: string,
  ): Promise<string | undefined>;
  config: W5CanopyJsonWritePort;
  isInvalidPrimaryConfig(root: string, error: unknown): boolean;
  normalizeHooks(hooks: Input['hooks']): HookOverrides | undefined;
}

function invalid(message: string): never {
  throw new CoreLifecycleRefusedError('invalid-request', message);
}

function scripts(
  input: NonNullable<Input['scripts']>,
  keepDeletes: boolean,
): ScriptInputMap | undefined {
  const values: ScriptInputMap = {};
  for (const [name, value] of Object.entries(input)) {
    if (
      value === null ||
      typeof value === 'string' ||
      isScriptDefinition(value)
    )
      values[name] = value;
  }
  const normalized = normalizeScriptInputMap(values);
  if (!normalized || keepDeletes) return normalized;
  const entries = Object.entries(normalized).filter(
    ([, value]) => value !== null,
  );
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function set(
  document: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (value === undefined || value === null) delete document[key];
  else document[key] = value;
}

function repoEntry(value: unknown): value is Record<string, unknown> & {
  id: string;
  name: string;
  url: string;
} {
  return (
    isJsonObject(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.url === 'string'
  );
}

/** Compute all edits before touching either file. Only the peer supplies local
 * selections. Existing members can be addressed entirely by their portable ID. */
function editManifest(
  file: Record<string, unknown>,
  config: WorkspaceConfigFile,
  input: Input,
  paths: readonly (string | null)[],
  reach: SourceChangeReach,
): SourceChangeBindingsDecision | undefined {
  if (input.scripts !== undefined)
    set(file, 'scripts', scripts(input.scripts, false));
  if (input.hooks !== undefined) {
    const hooks = Object.entries(
      reach.normalizeHooks(input.hooks) ?? {},
    ).filter(([, actions]) => Array.isArray(actions));
    set(file, 'hooks', hooks.length ? Object.fromEntries(hooks) : undefined);
  }
  if (input.plugins !== undefined) {
    const refs = new Map<
      string,
      ReturnType<typeof normalizeShareablePluginRef>
    >();
    for (const entry of input.plugins) {
      const ref = normalizeShareablePluginRef(entry);
      const key = getShareablePluginRefKey(ref);
      if (!refs.has(key)) refs.set(key, ref);
    }
    set(file, 'plugins', refs.size ? [...refs.values()] : undefined);
  }
  if (input.startPage !== undefined) {
    if (input.startPage !== null && !isProjectStartPage(input.startPage))
      invalid('Invalid start page');
    set(file, 'startPage', input.startPage);
  }
  if (config.type === 'single-repo') {
    if (
      input.repoAdds ||
      input.repoRemovals ||
      input.repoScriptChanges ||
      input.repoHookChanges ||
      input.claudeMd !== undefined
    )
      throw new CoreLifecycleRefusedError(
        'not-multi-repo',
        'Only a multi-repo project has repository and instruction changes.',
      );
    return undefined;
  }
  const raw: unknown[] = Array.isArray(file.repos) ? file.repos : [];
  const repos = raw.filter(repoEntry);
  if (repos.length !== raw.length) invalid('Invalid repository entry.');
  const additions = (input.repoAdds ?? []).map((add, i) => {
    const repoId = add.repoId;
    if (!repoId) invalid('Repository additions require a resolved ID.');
    validateId(repoId, 'repoId');
    const repoPath = paths[i] ?? undefined;
    return {
      repoId,
      repoPath,
      repoName: add.repoName,
      url: add.remoteUrl.trim(),
      scripts: add.scripts,
      hooks: add.hooks,
    };
  });
  for (const change of input.repoScriptChanges ?? []) {
    const entry = repos.find((repo) => repo.id === change.repoId);
    const add = additions.find((repo) => repo.repoId === change.repoId);
    if (entry) set(entry, 'scripts', scripts(change.scripts, true));
    else if (add) add.scripts = change.scripts;
    else invalid('The selected repository is missing from this project.');
  }
  for (const change of input.repoHookChanges ?? []) {
    const entry = repos.find((repo) => repo.id === change.repoId);
    const add = additions.find((repo) => repo.repoId === change.repoId);
    if (entry) set(entry, 'hooks', reach.normalizeHooks(change.hooks));
    else if (add) add.hooks = change.hooks;
    else invalid('The selected repository is missing from this project.');
  }
  const remaining = repos.filter(
    (repo) => !input.repoRemovals?.includes(repo.id),
  );
  for (const add of additions) {
    if (!add.url) invalid('A repository needs a remote URL.');
    const matches = (url: string): boolean =>
      url === add.url || remoteUrlsMatch(url, add.url);
    const prior = remaining.find((repo) => repo.id === add.repoId);
    if (prior && !matches(prior.url))
      throw new CoreLifecycleRefusedError(
        'repository-id-conflict',
        'That repository ID already has a different URL.',
      );
    if (
      !add.repoPath &&
      !config.repos.some(
        (repo) =>
          repo.id === add.repoId ||
          (repo.manifestUrl && matches(repo.manifestUrl)),
      )
    )
      throw new CoreLifecycleRefusedError(
        'repository-not-local',
        'The repository has no local binding.',
      );
    if (!prior && !remaining.some((repo) => matches(repo.url)))
      remaining.push({
        id: add.repoId,
        name: add.repoName,
        url: add.url,
        ...(add.scripts && { scripts: scripts(add.scripts, true) }),
        ...(add.hooks && { hooks: reach.normalizeHooks(add.hooks) }),
      });
  }
  file.repos = remaining;
  return {
    kind: 'workspace.sourceChanges.bindings',
    manifestRepositories: remaining,
    repositoryAdds: additions,
    repositoryRemovals: input.repoRemovals ?? [],
  };
}

function parseSelection(
  raw: string | undefined,
): ReturnType<typeof WorkspaceSourceChangeSelectionSchema.parse> | undefined {
  if (raw === undefined) return undefined;
  try {
    return WorkspaceSourceChangeSelectionSchema.parse(JSON.parse(raw));
  } catch {
    return invalid('The selected repositories are invalid.');
  }
}

export async function applySourceChangesOnDaemon(
  input: Input,
  context: CanopyHandlerContext,
  host: {
    options: W5HostedSourceRepoInitModuleOptions;
    runKeyed: W5KeyedOperationRunner;
    store: W5CommitLogFileStore;
    paths: W5CompositionPaths;
    index: WorkspaceIndexRepository;
    manifest: WorkspaceManifestRepository;
  },
): Promise<CoreWorkspaceSourceChangesApplyResult> {
  const { options, store, runKeyed, manifest, index } = host;
  const reach = options.reach.sourceChanges;
  const {
    workspaceId,
    expectedRevision,
    expectedWorktreesRevision,
    _meta,
    ...request
  } = input;
  const operation = 'core.workspace.sourceChanges.apply';
  const idempotencyKey = context.metadata.idempotencyKey;
  if (!idempotencyKey || idempotencyKey !== _meta.idempotencyKey)
    invalid('The source change retry key is missing or inconsistent.');
  const selection = parseSelection(context.metadata.sourceChangeSelection);
  const worktreeId =
    input.target.mode === 'existing'
      ? input.target.worktreeId
      : selection?.createdWorktreeId;
  if (
    !worktreeId ||
    (input.target.mode === 'existing' && selection?.createdWorktreeId)
  )
    invalid('A new checkout must be prepared before applying changes.');
  validateId(workspaceId, 'workspaceId');
  validateId(worktreeId, 'worktreeId');
  const paths = selection?.paths ?? [];
  if (selection && paths.length !== (input.repoAdds?.length ?? 0))
    invalid('The selected repositories changed.');
  const check = createW5ExpectedRevisionCheck((...args) =>
    store.readRevisions(...args),
  );
  const workspace = { kind: 'workspace', workspaceId } as const;
  const list = { kind: 'worktrees', workspaceId } as const;
  const checkRevisions = async (): Promise<void> => {
    await check(workspace, expectedRevision);
    await check(list, expectedWorktreesRevision);
  };
  const readers = createW5RecordImageReaders({
    root: () => options.host.root,
    store,
  });
  const releases: (() => void)[] = [];
  try {
    return await runKeyed(
      {
        caller: w5DaemonReceiptCaller(
          context.caller.principalId,
          'workspace-source-changes',
        ),
        operation,
        idempotencyKey,
        parameters: {
          workspaceId,
          ...request,
          worktreeId,
          variant: selection?.variant,
          paths: paths.map((path) =>
            path === null
              ? null
              : projectW5HostPathFingerprint(path, options.pathFlavor),
          ),
        },
        admit: async () => {
          const release = await options.guard?.(
            operation,
            { workspaceId, worktreeId },
            context,
          );
          if (release) releases.push(release);
          const snapshot = await index.read();
          if (
            snapshot.authority === 'unreadable' ||
            snapshot.unreadableRowIds?.includes(workspaceId)
          )
            throw new CoreLifecycleRefusedError(
              'index-unavailable',
              'The project list could not be read.',
            );
          if (
            snapshot.entries.filter((entry) => entry.id === workspaceId)
              .length !== 1
          )
            throw new CoreLifecycleRefusedError(
              'not-found',
              'The project could not be identified.',
            );
          await checkRevisions();
        },
        isPreEffectRefusal: (error) =>
          error instanceof CoreLifecycleRefusedError,
      },
      (outcome) => CoreWorkspaceSourceChangesApplyResultSchema.parse(outcome),
      async (commit, attempt) => {
        const read = await manifest.read(workspaceId);
        if (read.authority !== 'ok')
          throw new CoreLifecycleRefusedError(
            'configuration-unavailable',
            'The project settings could not be read.',
          );
        const { config } = options.reach.normalizeWorkspaceConfig(read);
        if (
          config.type === 'cowork' ||
          (selection &&
            selection.variant !==
              (config.type === 'multi-repo' ? 'workspace' : 'project'))
        )
          invalid('The project type changed.');
        if (
          config.type === 'multi-repo'
            ? !config.sourceRepoPath
            : !config.repoPath
        )
          throw new CoreLifecycleRefusedError(
            'no-source-repository',
            'Project does not have a source repository',
          );
        const rows = await readers.worktrees((row) => row).read(workspaceId);
        if (rows.authority !== 'ok' || !rows.complete)
          throw new CoreLifecycleRefusedError(
            'worktrees-unavailable',
            'The project worktrees could not be read.',
          );
        const matches = rows.worktrees.filter((row) => row.uuid === worktreeId);
        if (matches.length !== 1)
          throw new CoreLifecycleRefusedError(
            'not-found',
            'The worktree could not be identified.',
          );
        const root = await reach.lookupRoot(workspaceId, worktreeId);
        if (!root)
          throw new CoreLifecycleRefusedError(
            'checkout-unavailable',
            'The checkout could not be resolved.',
          );
        // A single project can repair its invalid primary config. Other read
        // failures, including an unreadable secondary candidate, must surface.
        const existing = await reach.config
          .read(root)
          .catch((error: unknown) => {
            if (
              config.type === 'single-repo' &&
              reach.isInvalidPrimaryConfig(root, error)
            )
              return null;
            throw error;
          });
        const file = existing ?? { version: 1 };
        const bindings = editManifest(file, config, input, paths, reach);
        const result = CoreWorkspaceSourceChangesApplyResultSchema.parse({
          workspaceId,
          worktreeId,
          branchName: matches[0].branchName,
          createdWorktree: input.target.mode === 'new',
          ...(bindings && {
            localRepoBindingsUpdated: syncSourceChangeRepoBindings(
              config.repos,
              bindings,
            ).updated,
          }),
        });
        await checkRevisions();
        context.signal.throwIfAborted();
        attempt.beforeEffects();
        if (input.claudeMd !== undefined) {
          const files = {
            ...NODE_INSTRUCTION_FILE_READS,
            readText: (path: string): Promise<string> =>
              readRegularFile(path, { noFollow: true }),
          };
          await applyProjectInstructionsChange(
            await resolveOptionalProjectInstructionFile(root, files),
            input.claudeMd,
            {
              readText: files.readText,
              write: (target, content) =>
                writeProjectInstructionFile(target, content, {
                  writeText: (path, text) =>
                    writeRegularFile(path, text, { noFollow: true }),
                }),
            },
          );
        }
        await reach.config.write(root, file);
        await store.withCommit(
          {
            ...commit,
            locks: createW5CompositionLocks(host.paths)({
              manifests: [workspaceId],
              lists: [workspaceId],
            }),
            expectedRevisions: [
              ...(expectedRevision === undefined
                ? []
                : [{ resource: workspace, revision: expectedRevision }]),
              ...(expectedWorktreesRevision === undefined
                ? []
                : [{ resource: list, revision: expectedWorktreesRevision }]),
            ],
            outcome: result,
          },
          async () => {
            if (!bindings) return;
            await manifest.serialize(workspaceId, async () => {
              const current = await manifest.read(workspaceId);
              if (current.authority !== 'ok')
                throw new CoreLifecycleRefusedError(
                  'configuration-unavailable',
                  'The project settings changed.',
                );
              const updated =
                options.reach.normalizeWorkspaceConfig(current).config;
              if (
                updated.type !== config.type ||
                updated.sourceRepoPath !== config.sourceRepoPath
              )
                invalid('The source repository changed.');
              const synced = syncSourceChangeRepoBindings(
                updated.repos,
                bindings,
              );
              result.localRepoBindingsUpdated = synced.updated;
              if (synced.updated) {
                const raw: unknown[] = Array.isArray(current.document.repos)
                  ? current.document.repos
                  : [];
                const byId = new Map(
                  raw.filter(isJsonObject).map((repo) => [repo.id, repo]),
                );
                const repos = synced.repos.map((repo) => ({
                  ...byId.get(repo.id),
                  ...repo,
                }));
                await manifest.replaceDocument(
                  workspaceId,
                  { ...current.document, repos },
                  current,
                );
              }
            });
          },
        );
        return result;
      },
    );
  } finally {
    for (const release of releases) release();
  }
}
