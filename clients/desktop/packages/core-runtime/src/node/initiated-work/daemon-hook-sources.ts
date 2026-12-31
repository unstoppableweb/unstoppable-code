import { join } from 'node:path';
import {
  CORE_INITIATED_WORK_SOURCE_BINDING_PENDING,
  CORE_INITIATED_WORK_SOURCE_GRANTS,
  CORE_INITIATED_WORK_SOURCE_QUERIES,
  CORE_INITIATED_WORK_SOURCE_UNSAFE_CONFIG,
  type CoreHookSourceTarget,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { IdentifierValidationError, validateId } from '../identifiers';
import type {
  CanopyJsonScriptsView,
  CanopyJsonSourcePort,
} from '../script/canopy-json-port';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { worktreeCheckoutName } from '../w5/worktree-storage-keys';
import { worktreeCheckoutRootOfManifest } from '../workspace/worktree-checkout-location';
import {
  referenceRepoRoot,
  shadowBaselineReadPath,
  type ReferenceRepoRoot,
} from '../workspace/repo-shadow-baseline';
import { addOrganizationSourceHookBindings } from '../workspace/source-hook-context-bindings';
import type {
  HookAction,
  WorkspaceConfigFile,
} from '../workspace/workspace-config-types';
import type {
  WorkspaceConfigNormalizer,
  WorkspaceConfigNormalizerPort,
} from '../workspace/workspace-config-normalizer';
import {
  createCoreInitiatedWorkSourceHandlers,
  settleManifestReads,
  toHookOverridesWith,
  type CoreHookSourceHost,
  type HookSourceLayerInputs,
  type HookSourceLayerRead,
} from './hook-sources';

export const CORE_INITIATED_WORK_SOURCE_CALLER_GRANTS = [
  CORE_INITIATED_WORK_SOURCE_GRANTS.read,
] as const;

export interface DaemonHookSourceHostOptions {
  dataRoot: string;
  canopyJson: CanopyJsonSourcePort;
  normalizer: WorkspaceConfigNormalizer;
  normalizeHookInputMap?: WorkspaceConfigNormalizerPort['normalizeHookInputMap'];
  repoRoot?: ReferenceRepoRoot;
  settleManifestReads?: boolean;
}

function organizationHookBindingPending(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_INITIATED_WORK_SOURCE_BINDING_PENDING,
    message: "This project's organization hooks must be bound first.",
    retry: { kind: 'same_request' },
  });
}

export class DaemonHookSourceConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DaemonHookSourceConfigurationError';
  }
}

export class DaemonHookSourceRepoNotFoundError extends Error {
  constructor(workspaceId: string, repoId: string) {
    super(`Repo ${repoId} not found in project ${workspaceId}`);
    this.name = 'DaemonHookSourceRepoNotFoundError';
  }
}

export function redactHookSourceWireError(
  error: unknown,
): CanopyOperationError {
  if (error instanceof CanopyOperationError) {
    if (error.payload.details === undefined) return error;
    const payload = { ...error.payload };
    delete payload.details;
    return new CanopyOperationError(payload, error.runtimeCause ?? error);
  }
  return new CanopyOperationError(
    {
      kind: 'internal',
      message: 'The operation failed.',
      retry: { kind: 'never' },
    },
    error,
  );
}

export function createDaemonHookSourceHost(
  options: DaemonHookSourceHostOptions,
): CoreHookSourceHost<HookAction> {
  const { dataRoot, canopyJson, normalizer } = options;
  const normalizeHooks: WorkspaceConfigNormalizerPort['normalizeHookInputMap'] =
    options.normalizeHookInputMap ?? normalizer.readStoredHooks;
  const manifests = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();

  async function readConfig(workspaceId: string): Promise<WorkspaceConfigFile> {
    return normalizer.normalizeWorkspaceConfig(
      await manifests.read(workspaceId),
    ).config;
  }

  function worktreeDir(
    config: WorkspaceConfigFile,
    workspaceId: string,
    worktreeId: string,
  ): string {
    return join(
      dataRoot,
      'workspaces',
      workspaceId,
      worktreeCheckoutRootOfManifest(config),
      worktreeCheckoutName(workspaceId, worktreeId),
    );
  }

  async function readCanopyJson(
    dirPath: string,
  ): Promise<CanopyJsonScriptsView | null> {
    const verdict = await canopyJson.read(dirPath);
    if (verdict.kind === 'missing') return null;
    if (verdict.kind === 'invalid') {
      if (verdict.unsafe === true) {
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: CORE_INITIATED_WORK_SOURCE_UNSAFE_CONFIG,
          message: 'The repository canopy.json cannot be read safely.',
          retry: { kind: 'never' },
        });
      }
      throw new DaemonHookSourceConfigurationError(verdict.message);
    }
    return verdict.file;
  }

  async function workspaceRootManifest(
    config: WorkspaceConfigFile,
    workspaceRootPath: string | undefined,
  ): Promise<CanopyJsonScriptsView | null> {
    const rootPath =
      workspaceRootPath ??
      (config.sourceRepoPath
        ? await shadowBaselineReadPath(
            dataRoot,
            await referenceRepoRoot(config.sourceRepoPath, options.repoRoot),
          )
        : undefined);
    return rootPath ? readCanopyJson(rootPath) : null;
  }

  async function projectLayers(
    workspaceId: string,
    worktreeId: string | undefined,
  ): Promise<HookSourceLayerRead<HookAction>> {
    const config = await readConfig(workspaceId);
    const checkout = worktreeId
      ? worktreeDir(config, workspaceId, worktreeId)
      : undefined;
    const repoManifest = await readCanopyJson(
      checkout ?? config.repoPath ?? '',
    );
    return read(
      {
        scope: 'project',
        sourceHooks: repoManifest?.hooks,
        localHooks: config.hooks,
      },
      config,
    );
  }

  async function workspaceRootLayers(
    workspaceId: string,
    worktreeId: string | undefined,
  ): Promise<HookSourceLayerRead<HookAction>> {
    const config = await readConfig(workspaceId);
    const workspaceManifest = await workspaceRootManifest(
      config,
      worktreeId ? worktreeDir(config, workspaceId, worktreeId) : undefined,
    );
    return read(
      {
        scope: 'workspace-root',
        sourceHooks: workspaceManifest?.hooks,
        localHooks: config.hooks,
      },
      config,
    );
  }

  async function workspaceRepoLayers(
    workspaceId: string,
    repoId: string,
    worktreeId: string | undefined,
  ): Promise<HookSourceLayerRead<HookAction>> {
    const config = await readConfig(workspaceId);
    const repo = config.repos.find((candidate) => candidate.id === repoId);
    if (!repo) throw new DaemonHookSourceRepoNotFoundError(workspaceId, repoId);
    const workspaceRootPath = worktreeId
      ? worktreeDir(config, workspaceId, worktreeId)
      : undefined;
    const repoPath = workspaceRootPath
      ? join(workspaceRootPath, 'repos', repoId)
      : repo.repoPath;
    const repoRead = readCanopyJson(repoPath);
    const rootRead = workspaceRootManifest(config, workspaceRootPath);
    const [repoManifest, workspaceManifest] =
      options.settleManifestReads === true
        ? await settleManifestReads(repoRead, rootRead)
        : await Promise.all([repoRead, rootRead]);
    const manifestRepo = workspaceManifest
      ? canopyJson.repoEntry(workspaceManifest, repoId)
      : undefined;
    return read(
      {
        scope: 'workspace-repo',
        sourceHooks: repoManifest?.hooks,
        manifestHooks: manifestRepo?.hooks,
        localHooks: repo.hooks,
      },
      config,
    );
  }

  function read(
    layers: HookSourceLayerInputs<HookAction>,
    config: WorkspaceConfigFile,
  ): HookSourceLayerRead<HookAction> {
    return {
      layers,
      bindLocalHooks: (resolved, bindOptions) => {
        if (
          bindOptions?.bindOrganizationHooks === true &&
          config.owner !== undefined
        ) {
          const source =
            layers.scope === 'workspace-repo'
              ? toHookOverridesWith(resolved, normalizeHooks)
              : layers.sourceHooks;
          if (
            addOrganizationSourceHookBindings(
              source,
              layers.localHooks,
              config.owner.organizationId,
            ) !== layers.localHooks
          ) {
            return Promise.reject(organizationHookBindingPending());
          }
        }
        return Promise.resolve({
          hooks: layers.localHooks,
          owner: config.owner,
        });
      },
    };
  }

  function validateTarget(target: CoreHookSourceTarget): void {
    validateId(
      target.workspaceId,
      target.kind === 'project' ? 'projectId' : 'workspaceId',
    );
    if (target.worktreeId) validateId(target.worktreeId, 'worktreeId');
    if (target.kind === 'workspace-repo') validateId(target.repoId, 'repoId');
  }

  return {
    async readLayers(target) {
      validateTarget(target);
      switch (target.kind) {
        case 'project':
          return projectLayers(target.workspaceId, target.worktreeId);
        case 'workspace-root':
          return workspaceRootLayers(target.workspaceId, target.worktreeId);
        case 'workspace-repo':
          return workspaceRepoLayers(
            target.workspaceId,
            target.repoId,
            target.worktreeId,
          );
      }
    },
    isInvalidTarget: (error) => error instanceof IdentifierValidationError,
  };
}

export function createCoreInitiatedWorkSourceReadModule(
  host: CoreHookSourceHost<HookAction>,
): RuntimeModule {
  const { queries } = createCoreInitiatedWorkSourceHandlers(host);
  return defineRuntimeModule({
    name: 'core.initiatedWork.source',
    plane: 'core',
    definitions: {
      queries: {
        'core.initiatedWork.source.get':
          CORE_INITIATED_WORK_SOURCE_QUERIES['core.initiatedWork.source.get'],
        'core.initiatedWork.source.list':
          CORE_INITIATED_WORK_SOURCE_QUERIES['core.initiatedWork.source.list'],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.initiatedWork.source.get': async (params, context) => {
          try {
            return await queries['core.initiatedWork.source.get'](
              params,
              context,
            );
          } catch (error) {
            throw redactHookSourceWireError(error);
          }
        },
        'core.initiatedWork.source.list': async (params, context) => {
          try {
            return await queries['core.initiatedWork.source.list'](
              params,
              context,
            );
          } catch (error) {
            throw redactHookSourceWireError(error);
          }
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
