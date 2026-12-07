import {
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreWorkspaceHooksUpdateParams,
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
import type {
  HookAction,
  HookInputMap,
} from '../../workspace/workspace-config-types';
import {
  ScriptHookSettingsRefusedError,
  type WorkspaceHooksChange,
} from './settings';

/** The workspace writes the daemon hosts for its desktop peer (CAN-4413). */
export const W5_HOSTED_HOOK_SETTINGS_OPERATIONS: readonly string[] = [
  'core.workspace.hooks.update',
];

/**
 * The marker only the launching desktop's proven peer holds (CAN-4413).
 * `core.workspace.write` reaches every same-user peer (tracked before W15),
 * so the hosted save requires this too: a window, bridge, Portal or CLI
 * connection never reaches it.
 */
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

type WireHookMap = NonNullable<
  Extract<
    CoreWorkspaceHooksUpdateParams['change'],
    { kind: 'replace' }
  >['hooks']
>;

type StoredHookActionGuard = (action: unknown) => action is HookAction;

/**
 * A wire hook map as the desktop stores it. An action the stored read would
 * drop is refused before any key is used, as Electron main's host refuses it.
 */
function hookMap(
  map: WireHookMap | undefined,
  isStoredHookAction: StoredHookActionGuard,
): HookInputMap | undefined {
  if (map === undefined) return undefined;
  const hooks: HookInputMap = {};
  for (const [trigger, actions] of Object.entries(map)) {
    if (actions === null) {
      hooks[trigger] = null;
      continue;
    }
    const stored: HookAction[] = [];
    for (const action of actions) {
      if (!isStoredHookAction(action))
        throw new ScriptHookSettingsRefusedError(
          'invalid-request',
          'A hook action is not valid.',
        );
      stored.push(action);
    }
    hooks[trigger] = stored;
  }
  return hooks;
}

function hooksChange(
  change: CoreWorkspaceHooksUpdateParams['change'],
  isStoredHookAction: StoredHookActionGuard,
): WorkspaceHooksChange {
  return change.kind === 'replace'
    ? { kind: 'replace', hooks: hookMap(change.hooks, isStoredHookAction) }
    : {
        kind: 'repositories',
        repos: change.repos.map((repo) => ({
          repoId: repo.repoId,
          hooks: hookMap(repo.hooks, isStoredHookAction),
        })),
      };
}

/** A peer-supplied context: a serialized workspace context or `null`. */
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

/**
 * The daemon host of `core.workspace.hooks.update` over the W5 binding. Only
 * the launching desktop's proven peer holds the grant, so a call's source is
 * fixed to `desktop` and its `hookExecutionContext` is the context Electron
 * main captured for it. A save that sets hooks without one is refused by the
 * settings command, so nothing is bound by default.
 */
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
  /**
   * The daemon's instruction guard, run when a new key is admitted (a
   * same-key retry replays first, as CAN-4370 requires) and released once
   * settled.
   */
  readonly guard?: RuntimeInstructionGuard;
  /** The desktop read's stored hook action check, as Electron main's host uses it. */
  readonly isStoredHookAction: StoredHookActionGuard;
}

/** `core.workspace.hooks.update` on the daemon's W5 host (CAN-4413). */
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
