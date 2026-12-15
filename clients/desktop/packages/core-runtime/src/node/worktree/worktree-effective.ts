import { isAbsolute, join } from 'node:path';
import {
  CORE_WORKTREE_EFFECTIVE_BINDING_PENDING,
  type CoreWorktreeEffectiveGetParams,
  type CoreWorktreeEffectiveGetResult,
} from '@canopy/protocol/canopy-core';
import { normalizeScriptInputMap } from '@canopy/protocol/scripts';
import { CanopyOperationError } from '../../runtime/errors';
import {
  isDisabledHookSource,
  resolveLayeredHookSources,
  type HookSourceLayerInputs,
  type HookSourceMap,
} from '../initiated-work/hook-sources';
import type {
  CanopyJsonScriptsView,
  CanopyJsonSourcePort,
} from '../script/canopy-json-port';
import { conductorReader } from '../script/conductor-json';
import {
  resolveProjectScriptMap,
  resolveWorkspaceRepoScriptMap,
  resolveWorkspaceRootScriptMap,
  type ResolvedScriptMap,
} from '../script/definitions';
import { normalizeLegacyScriptFields } from '../script/legacy-script-fields';
import { readNodeW5File } from '../w5/file-store';
import * as shadow from '../workspace/repo-shadow-baseline';
import { addOrganizationSourceHookBindings } from '../workspace/source-hook-context-bindings';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import {
  worktreeCheckoutNameOfRow,
  worktreeSavedReferencesOfRow,
} from '../w5/worktree-storage-keys';
import { overlaySourceRepos } from '../workspace/source-overlay';
import type {
  WorkspaceConfigNormalizer,
  WorkspaceConfigNormalizerPort,
} from '../workspace/workspace-config-normalizer';
import type {
  HookAction,
  HookInputMap,
  HookOverrides,
  WorkspaceConfigFile,
} from '../workspace/workspace-config-types';
import { worktreeCheckoutRootOfManifest } from '../workspace/worktree-checkout-location';

// CAN-9912: core.worktree.effective.get, read as main's
// resolveWorktreeEffectiveFor: a failed read refuses, never "no overrides".

export function toScriptOverrides(
  resolved: ResolvedScriptMap,
): ReturnType<typeof normalizeScriptInputMap> {
  const overrides: Parameters<typeof normalizeScriptInputMap>[0] = {};
  for (const [name, field] of Object.entries(resolved)) {
    if (field?.definition) overrides[name] = field.definition;
    else if (field?.source.endsWith('-disabled')) overrides[name] = null;
  }
  return normalizeScriptInputMap(overrides);
}

type HookInputMapNormalizer =
  WorkspaceConfigNormalizerPort['normalizeHookInputMap'];

export function toHookOverridesWith(
  resolved: HookSourceMap<HookAction>,
  normalize: HookInputMapNormalizer,
): HookOverrides | undefined {
  const overrides: HookInputMap = {};
  for (const [triggerName, field] of Object.entries(resolved)) {
    if (Array.isArray(field.actions)) overrides[triggerName] = field.actions;
    else if (isDisabledHookSource(field.source)) overrides[triggerName] = null;
  }
  return normalize(overrides);
}

export interface WorktreeEffectiveReaderOptions {
  readonly dataRoot: string;
  readonly canopyJson: CanopyJsonSourcePort;
  readonly normalizer: WorkspaceConfigNormalizer;
  readonly normalizeHookInputMap: HookInputMapNormalizer;
  readonly repoRoot?: shadow.ReferenceRepoRoot;
}

export const storageUnavailable = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'unavailable',
    message:
      'Workspace storage is temporarily unavailable. Try again in a moment.',
    retry: { kind: 'same_request' },
  });

export const bindingPending = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_WORKTREE_EFFECTIVE_BINDING_PENDING,
    message: "This project's organization hooks must be bound first.",
    retry: { kind: 'same_request' },
  });

type Overrides = CoreWorktreeEffectiveGetResult['worktrees'][string];
type Scope = Pick<Overrides, 'effectiveScripts' | 'effectiveHooks'>;
type Layers = readonly [ResolvedScriptMap, HookSourceMap<HookAction>];
type Manifest = CanopyJsonScriptsView | null;
export interface LayerResolvers {
  pending(): boolean;
  project(path: string, file: Manifest): Promise<Layers>;
  repo(
    repo: WorkspaceConfigFile['repos'][number],
    repoPath: string,
    repoFile: Manifest,
    rootFile: Manifest,
  ): Promise<Layers>;
  root(rootPath: string, rootFile: Manifest): Promise<Layers>;
}

/** The canopy.json a folder holds, or null; a malformed one refuses. */
export function manifestReader(
  canopyJson: CanopyJsonSourcePort,
): (dirPath: string) => Promise<CanopyJsonScriptsView | null> {
  return async (dirPath) => {
    const verdict = await canopyJson.read(dirPath);
    if (verdict.kind === 'invalid') throw new Error(verdict.message);
    return verdict.kind === 'valid' ? verdict.file : null;
  };
}

/**
 * One project's script and hook layers at given folders, as main's
 * script-resolver and hook-resolver read them. `pending()` is true once a
 * resolve met hooks main's binder would write (only when `bind`).
 */
export function createLayerResolvers(
  { canopyJson, normalizeHookInputMap }: WorktreeEffectiveReaderOptions,
  config: WorkspaceConfigFile,
  bind: boolean,
): LayerResolvers {
  const { owner } = config;
  let pending = false;
  const hooksOf = (
    layers: HookSourceLayerInputs<HookAction>,
    repo?: true,
  ): Promise<HookSourceMap<HookAction>> =>
    resolveLayeredHookSources(layers, (resolved) => {
      const { localHooks } = layers;
      const source = repo
        ? toHookOverridesWith(resolved, normalizeHookInputMap)
        : layers.sourceHooks;
      if (owner && bind)
        pending ||=
          addOrganizationSourceHookBindings(
            source,
            localHooks,
            owner.organizationId,
          ) !== localHooks;
      return Promise.resolve({ hooks: localHooks, owner });
    });
  return {
    pending: (): boolean => pending,
    project: async (path, file): Promise<Layers> => [
      await resolveProjectScriptMap({
        repoScripts: file?.scripts,
        localScripts: normalizeLegacyScriptFields(config),
        readConductor: conductorReader(path),
      }),
      await hooksOf({
        scope: 'project',
        sourceHooks: file?.hooks,
        localHooks: config.hooks,
      }),
    ],
    repo: async (repo, repoPath, repoFile, rootFile): Promise<Layers> => {
      const entry = rootFile && canopyJson.repoEntry(rootFile, repo.id);
      return [
        await resolveWorkspaceRepoScriptMap({
          repoScripts: repoFile?.scripts,
          workspaceManifestScripts: entry?.scripts,
          localScripts: repo.scripts,
          readConductor: conductorReader(repoPath),
        }),
        await hooksOf(
          {
            scope: 'workspace-repo',
            sourceHooks: repoFile?.hooks,
            manifestHooks: entry?.hooks,
            localHooks: repo.hooks,
          },
          true,
        ),
      ];
    },
    root: async (rootPath, rootFile): Promise<Layers> => [
      await resolveWorkspaceRootScriptMap({
        workspaceManifestScripts: rootFile?.scripts,
        localScripts: config.scripts,
        readConductor: conductorReader(rootPath),
      }),
      await hooksOf({
        scope: 'workspace-root',
        sourceHooks: rootFile?.hooks,
        localHooks: config.hooks,
      }),
    ],
  };
}
export function createWorktreeEffectiveReader(
  options: WorktreeEffectiveReaderOptions,
): (
  params: CoreWorktreeEffectiveGetParams,
) => Promise<CoreWorktreeEffectiveGetResult> {
  const { normalizer } = options;
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  });
  const index = readers.index(() => undefined);
  const manifests = readers.manifest();
  const worktreeLists = readers.worktrees((row) => row);
  const readManifest = manifestReader(options.canopyJson);
  const scope = ([scripts, hooks]: Layers): Scope =>
    ({
      effectiveScripts: toScriptOverrides(scripts),
      effectiveHooks: toHookOverridesWith(hooks, options.normalizeHookInputMap),
    }) as Record<keyof Scope, unknown> as Scope;

  return async ({ workspaceId, worktreeIds, bindOrganizationHooks }) => {
    const indexRead = await index.readStored();
    if (indexRead.authority === 'unreadable') throw storageUnavailable();
    const entry = indexRead.entries.find((row) => row.id === workspaceId);
    if (!entry || entry.type === 'cowork') return { worktrees: {} };
    const manifest = await manifests.read(workspaceId);
    const list = await worktreeLists.read(workspaceId);
    const { authority, config } = normalizer.normalizeWorkspaceConfig(manifest);
    if (authority === 'unreadable' || list.authority === 'unreadable')
      throw storageUnavailable();
    const rows = list.authority === 'ok' ? list.worktrees : [];
    const named = (row: (typeof rows)[number], id: string): boolean =>
      worktreeSavedReferencesOfRow(row).includes(id);
    const worktrees = rows.filter(
      (row) => !worktreeIds || worktreeIds.some((id) => named(row, id)),
    );
    if (
      list.authority === 'ok' &&
      !list.complete &&
      worktreeIds?.some((id) => !worktrees.some((row) => named(row, id)))
    )
      throw storageUnavailable();
    const checkoutRoot = worktreeCheckoutRootOfManifest(
      manifest.authority === 'ok' ? manifest.document : {},
    );
    // Pending only where main's binder would write (a repo binds resolved).
    const layers = createLayerResolvers(options, config, bindOrganizationHooks);

    let resolveOne: (wtPath: string) => Promise<Overrides>;
    if (entry.type === 'single-repo') {
      const { repoPath } = config;
      if (!repoPath || !isAbsolute(repoPath)) return { worktrees: {} };
      resolveOne = async (wtPath): Promise<Overrides> =>
        scope(await layers.project(wtPath, await readManifest(wtPath)));
    } else {
      // As main's readEffectiveWorkspaceConfig, outside per-worktree refusal.
      let { repos } = config;
      if (config.type !== 'single-repo' && config.sourceRepoPath) {
        const root = shadow.referenceRepoRoot(
          config.sourceRepoPath,
          options.repoRoot,
        );
        const source = await readManifest(await root).catch(
          (error: Error): never => {
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              message: error.message,
              retry: { kind: 'never' },
            });
          },
        );
        if (source && Object.prototype.hasOwnProperty.call(source, 'repos'))
          repos = overlaySourceRepos(config, source).repos;
      }
      resolveOne = async (wtPath): Promise<Overrides> => {
        const rootFile = await readManifest(wtPath);
        const scopes: Record<string, Scope> = {};
        for (const repo of repos) {
          const repoPath = join(wtPath, 'repos', repo.id);
          scopes[repo.id] = scope(
            await layers.repo(
              repo,
              repoPath,
              await readManifest(repoPath),
              rootFile,
            ),
          );
        }
        return {
          ...scope(await layers.root(wtPath, rootFile)),
          repos: scopes,
        };
      };
    }

    const answer: Record<string, Overrides> = {};
    for (const row of worktrees) {
      const wtPath = join(workspacesRoot, workspaceId, checkoutRoot);
      try {
        answer[row.uuid] = await resolveOne(
          join(wtPath, worktreeCheckoutNameOfRow(row)),
        );
      } catch {
        throw storageUnavailable();
      }
    }
    // No details: main binds by its own read, so this never nears the cap.
    if (layers.pending()) throw bindingPending();
    return { worktrees: answer };
  };
}
