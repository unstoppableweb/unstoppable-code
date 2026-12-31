import {
  resolveLayeredHookSources,
  toHookOverridesWith,
  type CoreHookSourceHost,
  type HookOwnerBinding,
} from '@canopy/core-runtime/node/initiated-work/hook-sources';
import type {
  W5BoundSourceHooks,
  W5OrganizationSourceHooksRequest,
} from '@canopy/core-runtime/node/w5/workspace-metadata/daemon-binding';
import { addOrganizationSourceHookBindings } from '@canopy/core-runtime/node/workspace/source-hook-context-bindings';
import type {
  HookAction,
  HookOverrides,
} from '@canopy/core-runtime/node/workspace/workspace-config-types';
import type { WorkspaceConfigNormalizerPort } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import type { CoreHookSourceTarget } from '@canopy/protocol/canopy-core';
import { PR_HOOK_TRIGGERS } from '@canopy/protocol/hook-triggers';
import type { DaemonPrPollerHost } from './github-pr-poller';

export interface DaemonPrPollerHookActionsOptions {
  readonly sources: Pick<CoreHookSourceHost<HookAction>, 'readLayers'>;
  readonly normalizeHookInputMap: WorkspaceConfigNormalizerPort['normalizeHookInputMap'];
  readonly organizationProjectsAvailable: () => boolean;
  readonly bindSourceHooks: (
    request: W5OrganizationSourceHooksRequest,
  ) => Promise<W5BoundSourceHooks>;
  readonly warn: (message: string, error: unknown) => void;
}

export function createDaemonPrPollerHookActions(
  options: DaemonPrPollerHookActionsOptions,
): DaemonPrPollerHost['hookActions'] {
  return async (projectId, worktreeId, target) => {
    const repoId = target.target === 'workspace-repo' ? target.repoId : null;
    if (repoId === undefined)
      throw new Error('A project repository needs an id to read its hooks.');
    const base = { workspaceId: projectId, worktreeId };
    const source: CoreHookSourceTarget =
      repoId !== null
        ? { kind: 'workspace-repo', ...base, repoId }
        : {
            kind: target.target === 'project' ? 'project' : 'workspace-root',
            ...base,
          };
    const read = await options.sources.readLayers(source);
    const resolved = await resolveLayeredHookSources(
      read.layers,
      async (soFar): Promise<HookOwnerBinding<HookAction>> => {
        const local = await read.bindLocalHooks(soFar);
        if (!local.owner || !options.organizationProjectsAvailable())
          return local;
        const sourceHooks =
          read.layers.scope === 'workspace-repo'
            ? toHookOverridesWith(soFar, options.normalizeHookInputMap)
            : read.layers.sourceHooks;
        const bound = addOrganizationSourceHookBindings(
          sourceHooks,
          local.hooks,
          local.owner.organizationId,
        );
        if (bound === local.hooks) return local;
        try {
          return await options.bindSourceHooks({
            workspaceId: projectId,
            ...(repoId !== null && { repoId }),
            sourceHooks,
          });
        } catch (error) {
          options.warn(
            '[github-poller] could not save which organization a new hook runs for',
            error,
          );
          return { hooks: bound, owner: local.owner };
        }
      },
    );
    const actions: HookOverrides = {};
    for (const triggerName of PR_HOOK_TRIGGERS)
      actions[triggerName] = resolved[triggerName]?.actions ?? null;
    return actions;
  };
}
