import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  CHAT_PLUGIN_WRITE_GRANT,
  ChatPluginProjectResultSchema,
  ChatPluginRelocateResultSchema,
  ChatPluginRemoveResultSchema,
  ChatPluginSkillDirMaterializeResultSchema,
  type ChatPluginProjectParams,
  type ChatPluginProjectResult,
  type ChatPluginRelocateParams,
  type ChatPluginRelocateResult,
  type ChatPluginRemoveParams,
  type ChatPluginSkill,
  type ChatPluginSkillDirMaterializeParams,
  type ChatPluginSkillDirMaterializeResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  daemonNotOfferedError,
  daemonUnavailableError,
} from './daemon-mcp-curated-route';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';

/**
 * Electron main's route to core-daemon, the sole writer of
 * `<data>/chat-plugins` (storage row `chat_plugins`, CAN-9911), over
 * `core.catalog.chatPlugin.*`. Selected on macOS, Linux and Windows. Main
 * never writes the folder: with the daemon unavailable a launch gets no
 * generated skill plugin or projected copy (the selection's warnings say
 * so), and cleanup and migration moves are skipped, as their best-effort
 * contract already allows.
 */
export const DAEMON_CHAT_PLUGIN_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export interface ChatPluginScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type ChatPluginCall =
  | {
      readonly operation: 'core.catalog.chatPlugin.skillDir.materialize';
      readonly params: ChatPluginSkillDirMaterializeParams;
    }
  | {
      readonly operation: 'core.catalog.chatPlugin.project';
      readonly params: ChatPluginProjectParams;
    }
  | {
      readonly operation: 'core.catalog.chatPlugin.remove';
      readonly params: ChatPluginRemoveParams;
    }
  | {
      readonly operation: 'core.catalog.chatPlugin.relocate';
      readonly params: ChatPluginRelocateParams;
    };

export interface ChatPluginRoutePorts {
  /** The host's platform, or null when it can't be told. */
  readonly platform: PlatformOperatingSystem | null;
  /** False once the daemon is latched unreachable. */
  readonly reachable: () => boolean;
  /** Sends one call to the daemon; rejects when it can't be reached. */
  readonly send: (call: ChatPluginCall) => Promise<unknown>;
  /** The worktree's owned-storage key, resolved at call time. */
  readonly worktreeKey: (projectId: string, worktreeId: string) => string;
  /** How long a migration move waits before it is skipped. */
  readonly relocateTimeoutMs?: number;
  readonly warn?: (message: string, fields: Record<string, string>) => void;
}

export type ChatPluginProjection =
  | {
      readonly kind: 'withoutMcpServers';
      readonly sourcePluginPath: string;
      readonly marketplaceId: string;
      readonly pluginName: string;
    }
  | {
      readonly kind: 'launch';
      readonly sourcePluginPath: string;
      readonly removeModules: boolean;
      readonly removeMcpServers: boolean;
    };

export interface DaemonChatPluginRoute {
  materializeSkillDir(
    scope: ChatPluginScope,
    skills: readonly ChatPluginSkill[],
  ): Promise<ChatPluginSkillDirMaterializeResult>;
  project(
    scope: ChatPluginScope,
    projection: ChatPluginProjection,
  ): Promise<ChatPluginProjectResult>;
  /** Best-effort: resolves once the daemon answered or refused; never rejects. */
  remove(scope: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId?: string;
  }): Promise<void>;
  /** Best-effort: answers `failed` instead of rejecting. */
  relocate(
    source: readonly string[],
    destination: readonly string[],
    mode: ChatPluginRelocateParams['mode'],
  ): Promise<ChatPluginRelocateResult['outcome']>;
}

const DEFAULT_RELOCATE_TIMEOUT_MS = 15_000;

function capabilityUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: "Chat plugin folders aren't available on this platform.",
    retry: { kind: 'never' },
  });
}

export function createDaemonChatPluginRoute(
  ports: ChatPluginRoutePorts,
): DaemonChatPluginRoute {
  const warn = ports.warn ?? logMainProcessWarn;

  /** Refuses before any send when the daemon can't be selected. */
  const send = async (call: ChatPluginCall): Promise<unknown> => {
    if (!ports.platform || !DAEMON_CHAT_PLUGIN_PLATFORMS[ports.platform]) {
      throw capabilityUnavailable();
    }
    if (!ports.reachable()) throw daemonUnavailableError('never');
    try {
      return await ports.send(call);
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      if (error instanceof CanopyClientError) {
        throw new CanopyOperationError(error.payload, error);
      }
      warn('Chat plugin folder write unavailable', {
        operation: call.operation,
        code: 'daemon_unreachable',
        reason: daemonUnreachableReason(error) ?? 'unknown',
      });
      throw daemonUnavailableError('never');
    }
  };

  return {
    async materializeSkillDir(scope, skills) {
      const raw = await send({
        operation: 'core.catalog.chatPlugin.skillDir.materialize',
        params: {
          projectId: scope.projectId,
          worktreeKey: ports.worktreeKey(scope.projectId, scope.worktreeId),
          chatId: scope.chatId,
          skills: skills.map((skill) => ({
            name: skill.name,
            sourceDir: skill.sourceDir,
          })),
        },
      });
      return ChatPluginSkillDirMaterializeResultSchema.parse(raw);
    },

    async project(scope, projection) {
      const chat = {
        projectId: scope.projectId,
        worktreeKey: ports.worktreeKey(scope.projectId, scope.worktreeId),
        chatId: scope.chatId,
      };
      const raw = await send({
        operation: 'core.catalog.chatPlugin.project',
        params:
          projection.kind === 'withoutMcpServers'
            ? {
                kind: 'withoutMcpServers',
                ...chat,
                sourcePluginPath: projection.sourcePluginPath,
                marketplaceId: projection.marketplaceId,
                pluginName: projection.pluginName,
              }
            : {
                kind: 'launch',
                ...chat,
                sourcePluginPath: projection.sourcePluginPath,
                removeModules: projection.removeModules,
                removeMcpServers: projection.removeMcpServers,
              },
      });
      return ChatPluginProjectResultSchema.parse(raw);
    },

    remove(scope) {
      // Resolved before the first await: inside a worktree purge only this
      // call's captured keys still know the removed row's storage key.
      let worktreeKey: string;
      try {
        worktreeKey = ports.worktreeKey(scope.projectId, scope.worktreeId);
      } catch {
        return Promise.resolve();
      }
      return send({
        operation: 'core.catalog.chatPlugin.remove',
        params: {
          projectId: scope.projectId,
          worktreeKey,
          ...(scope.chatId !== undefined ? { chatId: scope.chatId } : {}),
        },
      }).then(
        (raw) => {
          const result = ChatPluginRemoveResultSchema.safeParse(raw);
          if (!result.success || !result.data.removed) {
            warn('Failed to remove generated plugin state', {
              code: result.success
                ? (result.data.errorCode ?? 'unknown')
                : 'invalid_result',
            });
          }
        },
        (error: unknown) => {
          warn('Generated plugin state was not removed', {
            code:
              error instanceof CanopyOperationError
                ? error.payload.kind
                : 'unknown',
          });
        },
      );
    },

    async relocate(source, destination, mode) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<'failed'>((resolve) => {
        timer = setTimeout(
          () => resolve('failed'),
          ports.relocateTimeoutMs ?? DEFAULT_RELOCATE_TIMEOUT_MS,
        );
        timer.unref?.();
      });
      const moved = send({
        operation: 'core.catalog.chatPlugin.relocate',
        params: { source: [...source], destination: [...destination], mode },
      }).then(
        (raw) => {
          const result = ChatPluginRelocateResultSchema.safeParse(raw);
          return result.success ? result.data.outcome : 'failed';
        },
        (): 'failed' => 'failed',
      );
      try {
        return await Promise.race([moved, timeout]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}

// --- Electron main's production ports -------------------------------------

const owner = new AbortController();
const CLIENT_INSTANCE_ID = 'electron-main:chat-plugins';

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

async function acquireSession(
  operation: string,
): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('catalog_plugin_writes', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    logMainProcessWarn('Chat plugin folder write unavailable', {
      operation,
      code: 'data_root_mismatch',
    });
    throw daemonUnavailableError('never');
  }
  let session: ElectronDaemonClient;
  try {
    session = (
      await getElectronDaemonConnections().get(
        {
          principalId: 'local-desktop-user',
          clientInstanceId: CLIENT_INSTANCE_ID,
          authorityId: context.authorityId,
          interfaceKind: 'desktop',
          grants: [CHAT_PLUGIN_WRITE_GRANT],
        },
        owner.signal,
      )
    ).client;
  } catch (error) {
    throw owner.signal.aborted || daemonUnreachableReason(error) !== null
      ? error
      : markUnreachable(error, 'connection_lost');
  }
  if (!session.manifest.has('operations', operation)) {
    throw daemonNotOfferedError();
  }
  return session;
}

async function sendToDaemon(call: ChatPluginCall): Promise<unknown> {
  const session = await acquireSession(call.operation);
  switch (call.operation) {
    case 'core.catalog.chatPlugin.skillDir.materialize':
      return session.instruction(
        'core.catalog.chatPlugin.skillDir.materialize',
        call.params,
      );
    case 'core.catalog.chatPlugin.project':
      return session.instruction(
        'core.catalog.chatPlugin.project',
        call.params,
      );
    case 'core.catalog.chatPlugin.remove':
      return session.instruction('core.catalog.chatPlugin.remove', call.params);
    case 'core.catalog.chatPlugin.relocate':
      return session.instruction(
        'core.catalog.chatPlugin.relocate',
        call.params,
      );
  }
}

let defaultRoute: DaemonChatPluginRoute | undefined;

function route(): DaemonChatPluginRoute {
  defaultRoute ??= createDaemonChatPluginRoute({
    platform: hostPlatform(),
    reachable: () => !getElectronDaemonHealth().isLatched(),
    send: sendToDaemon,
    worktreeKey: worktreeStorageKey,
  });
  return defaultRoute;
}

export function materializeChatSkillPluginDir(
  scope: ChatPluginScope,
  skills: readonly ChatPluginSkill[],
): Promise<ChatPluginSkillDirMaterializeResult> {
  return route().materializeSkillDir(scope, skills);
}

export function projectChatPlugin(
  scope: ChatPluginScope,
  projection: ChatPluginProjection,
): Promise<ChatPluginProjectResult> {
  return route().project(scope, projection);
}

export function removeChatPluginDir(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId?: string;
}): Promise<void> {
  return route().remove(scope);
}

export function relocateChatPluginDir(
  source: readonly string[],
  destination: readonly string[],
  mode: ChatPluginRelocateParams['mode'],
): Promise<ChatPluginRelocateResult['outcome']> {
  return route().relocate(source, destination, mode);
}
