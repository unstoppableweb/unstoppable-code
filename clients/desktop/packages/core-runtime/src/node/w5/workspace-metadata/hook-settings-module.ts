import {
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  defineRuntimeModule,
  type RuntimeInstructionGuard,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  createCoreWorkspaceGuardedHandlers,
  type CoreWorkspaceGuardedHost,
} from '../../workspace/guarded-commands';
import { CoreWorkspaceAddressRefusedError } from '../../workspace/metadata-wire-errors';
import {
  createW5DaemonMetadataBinding,
  type W5DaemonMetadataBinding,
  type W5DaemonMetadataBindingOptions,
} from './daemon-binding';
import { hooksChange, type StoredHookActionGuard } from './hook-change';
import { ScriptHookSettingsRefusedError } from './settings';

export const W5_HOSTED_HOOK_SETTINGS_OPERATIONS: readonly string[] = [
  'core.workspace.hooks.update',
];

export const DAEMON_HOOK_SETTINGS_PEER_GRANT = 'core.workspace.hooks.write';
export const DAEMON_HOOK_SETTINGS_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [DAEMON_HOOK_SETTINGS_PEER_GRANT];

const HOOKS_UPDATE = 'core.workspace.hooks.update';

const INDEX_UNAVAILABLE_MESSAGE =
  "Couldn't update this project because the project list couldn't be read. Try again.";
const MALFORMED_CONTEXT_MESSAGE =
  "Couldn't save these hooks because the account they run as wasn't readable. Try again.";

function unserved(): never {
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This command is unavailable on this host.',
    retry: { kind: 'never' },
  });
}

async function admitWorkspace(
  binding: W5DaemonMetadataBinding,
  workspaceId: string,
): Promise<void> {
  const { entries, authority, unreadableRowIds } = await binding.index.read();
  if (authority === 'unreadable')
    throw new CoreWorkspaceAddressRefusedError(
      'index-unavailable',
      INDEX_UNAVAILABLE_MESSAGE,
    );
  const readable = entries.filter((entry) => entry.id === workspaceId).length;
  const unreadable = (unreadableRowIds ?? []).filter(
    (id) => id === workspaceId,
  ).length;
  if (readable + unreadable > 1)
    throw new CoreWorkspaceAddressRefusedError(
      'duplicate-workspace',
      `More than one project is stored as ${workspaceId}. Repair the project list and try again.`,
    );
  if (readable === 0)
    throw new CoreWorkspaceAddressRefusedError(
      'not-found',
      `Project ${workspaceId} not found.`,
    );
}

function admitHostContext(
  value: string | null | undefined,
): string | null | undefined {
  if (typeof value === 'string' && parseWorkspaceContext(value) === null)
    throw new ScriptHookSettingsRefusedError(
      'invalid-request',
      MALFORMED_CONTEXT_MESSAGE,
    );
  return value;
}

function createW5DaemonHookSettingsHost(
  binding: W5DaemonMetadataBinding,
  admitNewKey: () => Promise<void>,
  isStoredHookAction: StoredHookActionGuard,
): CoreWorkspaceGuardedHost {
  return {
    async updateHooks(input, call): Promise<void> {
      const hostExecutionContext = admitHostContext(input.hookExecutionContext);
      const change = hooksChange(input.change, isStoredHookAction);
      await binding
        .forCall(call.caller.principalId, {
          admitAddress: async () => {
            await admitWorkspace(binding, input.workspaceId);
            await admitNewKey();
          },
        })
        .settings.updateHooks({
          workspaceId: input.workspaceId,
          ...(input.expectedRevision !== undefined && {
            expectedRevision: input.expectedRevision,
          }),
          change,
          source: 'desktop',
          idempotencyKey: call.idempotencyKey,
          ...(hostExecutionContext !== undefined && { hostExecutionContext }),
        });
    },
    updatePlugins: unserved,
    updateRetention: unserved,
    updateCoworkSettings: unserved,
    updateWorktree: unserved,
    reorderWorktree: unserved,
    setWorktreeHooksPaused: unserved,
  };
}

export interface W5HostedHookSettingsModuleOptions extends W5DaemonMetadataBindingOptions {
  readonly guard?: RuntimeInstructionGuard;
  readonly isStoredHookAction: StoredHookActionGuard;
}

export function createW5HostedHookSettingsModule(
  options: W5HostedHookSettingsModuleOptions,
): RuntimeModule {
  const binding = createW5DaemonMetadataBinding(options);
  return defineRuntimeModule({
    name: 'core.workspace.hooks',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        [HOOKS_UPDATE]:
          CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[HOOKS_UPDATE],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [HOOKS_UPDATE]: async (params, context) => {
          if (!context.caller.grants.includes(DAEMON_HOOK_SETTINGS_PEER_GRANT))
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: 'This hook change is unavailable on this host.',
              retry: { kind: 'never' },
            });
          const releases: (() => void)[] = [];
          const admitNewKey = async (): Promise<void> => {
            const release = await options.guard?.(
              HOOKS_UPDATE,
              params,
              context,
            );
            if (release) releases.push(release);
          };
          try {
            return await createCoreWorkspaceGuardedHandlers(
              createW5DaemonHookSettingsHost(
                binding,
                admitNewKey,
                options.isStoredHookAction,
              ),
            )[HOOKS_UPDATE](params, context);
          } finally {
            for (const release of releases) release();
          }
        },
      },
      streams: {},
    },
  });
}
