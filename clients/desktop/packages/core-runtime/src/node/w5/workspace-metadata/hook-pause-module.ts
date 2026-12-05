import {
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS,
  CoreWorktreeHooksSetPausedResultSchema,
  type CoreWorktreeHooksSetPausedResult,
} from '@canopy/protocol/canopy-core';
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

/** The guarded W5 commands the daemon hosts: only the hook pause (CAN-8885). */
export const W5_HOSTED_HOOK_PAUSE_OPERATIONS: readonly string[] = [
  'core.worktree.hooks.setPaused',
];

const INDEX_UNAVAILABLE_MESSAGE =
  "Couldn't update this project because the project list couldn't be read. Try again.";

function unserved(): never {
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This command is unavailable on this host.',
    retry: { kind: 'never' },
  });
}

/**
 * RR5: the workspace is in the index exactly once, or the call is refused
 * before any key is reserved.
 */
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

/**
 * The daemon host of `core.worktree.hooks.setPaused` over the W5 binding. A
 * call's source is fixed to `desktop`: the grant admits only the launching
 * desktop, and `interfaceKind` is self-declared.
 */
function createW5DaemonHookPauseHost(
  binding: W5DaemonMetadataBinding,
  admitNewKey: () => Promise<void>,
): CoreWorkspaceGuardedHost {
  return {
    updateHooks: unserved,
    updatePlugins: unserved,
    updateRetention: unserved,
    updateCoworkSettings: unserved,
    updateWorktree: unserved,
    reorderWorktree: unserved,
    async setWorktreeHooksPaused(
      input,
      call,
    ): Promise<CoreWorktreeHooksSetPausedResult> {
      const { outcome } = await binding
        .forCall(call.caller.principalId, {
          admitAddress: async () => {
            await admitWorkspace(binding, input.workspaceId);
            await admitNewKey();
          },
        })
        .setWorktreeHooksPaused({
          ...input,
          source: 'desktop',
          idempotencyKey: call.idempotencyKey,
        });
      return CoreWorktreeHooksSetPausedResultSchema.parse(outcome);
    },
  };
}

export interface W5HostedHookPauseModuleOptions extends W5DaemonMetadataBindingOptions {
  /**
   * The daemon's instruction guard (the owner's mutation fence). The graph
   * guards only forwarded worker instructions, so this core-plane write runs
   * it itself, when a new key is admitted (a same-key retry replays first,
   * as CAN-4370 requires), and releases it once settled.
   */
  readonly guard?: RuntimeInstructionGuard;
}

const SET_PAUSED = 'core.worktree.hooks.setPaused';

/** `core.worktree.hooks.setPaused` on the daemon's W5 host (CAN-8885). */
export function createW5HostedHookPauseModule(
  options: W5HostedHookPauseModuleOptions,
): RuntimeModule {
  const binding = createW5DaemonMetadataBinding(options);
  return defineRuntimeModule({
    name: 'core.worktree.hooks',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.worktree.hooks.setPaused':
          CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
            'core.worktree.hooks.setPaused'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [SET_PAUSED]: async (params, context) => {
          const releases: (() => void)[] = [];
          const admitNewKey = async (): Promise<void> => {
            const release = await options.guard?.(SET_PAUSED, params, context);
            if (release) releases.push(release);
          };
          try {
            return await createCoreWorkspaceGuardedHandlers(
              createW5DaemonHookPauseHost(binding, admitNewKey),
            )[SET_PAUSED](params, context);
          } finally {
            for (const release of releases) release();
          }
        },
      },
      streams: {},
    },
  });
}
