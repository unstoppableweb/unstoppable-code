import {
  CanopyClientError,
  runAgentHostWrite,
  toCanopyClientError,
  type AgentHostWriteAttempt,
} from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  CHAT_LIFECYCLE_ROUTED_WORKSPACE_TYPES,
  chatLifecycleActionServed,
  chatLifecycleScopeReserved,
  parsedChatLifecycle,
  type ChatLifecycleInstruction as LifecycleInstruction,
  type ChatLifecycleWorkspaceType,
  type DaemonRoutedLifecycle,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import type {
  CoreChatVisualStageParams,
  CoreChatVisualStageResult,
  CanopyCallerDescriptor,
  CanopyInstructionResult,
  CanopyRequestMetadata,
} from '@canopy/protocol/canopy-core';
import { retiredChatScopeReason } from '../lib/retired-chat-scope-guard';
import { getWorkspaceType } from '../lib/workspace-registry';
import type { ChatCommandKeyFingerprints } from './chat-command-key-fingerprints';
import {
  capturedArchiveHost,
  capturedChatCommandRunsInMain,
} from './core-chat-command-adapter';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import {
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';
import type { ElectronDaemonClient } from './electron-daemon-host';

/**
 * CAN-9199 S28: desktop route for create, update, fork, restore and visual staging.
 * CAN-9908: and closes (`core.chat.delete`, `chat.archive_tab`): the daemon
 * runs the close hooks main holds over its owner channel
 * (chat-close-owner-responder.ts), so every client's close checks
 * close-blocking work, revokes secrets and tears down the session.
 * Under `in_process` (compiled production rows today) the in-process chat
 * command adapter answers as before. Under `daemon`, a command the daemon
 * chat host serves whole goes to `core-daemon` over Electron main's
 * proven-peer `core.chat.write` session with zero in-process fallback: an
 * unreachable daemon throws typed, a lost reply after dispatch (including a
 * local cancel, deadline or session teardown) throws
 * `CanopyOutcomeUnknownError` and keeps the command key bound, and a reached
 * daemon's refusal stays typed.
 *
 * The routed instruction handlers live in
 * daemon-chat-lifecycle-instructions-route.ts.
 *
 * Every other command stays in Electron main, because routing it would drop
 * an effect only main has today or reach a scope the daemon refuses:
 * - `chat.set_model`, `chat.create_file_tab`, `chat.set_approval_mode`,
 *   plan, thinking, speed, interface and proposal settings (live session
 *   sync), and main-only create and patch fields;
 * - every scope the daemon's workspace port refuses (Bot, plan-explore,
 *   code-review, standalone and reserved app scopes, pipeline editor, and a
 *   workspace that is not single-repo or multi-repo, such as Cowork), plus
 *   workflow assistant, retired and shared-container viewer scopes;
 * - another computer's command, a web core revision, and a legacy command
 *   carrying trusted execution options or the settings host.
 */

export const DAEMON_CHAT_LIFECYCLE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({ darwin: true, linux: true, win32: true });

export {
  DAEMON_CHAT_LIFECYCLE_ROUTED_PATCH_FIELDS,
  DAEMON_CHAT_LIFECYCLE_ROUTED_UPDATE_ACTIONS,
  type ChatLifecycleWorkspaceType,
  type DaemonRoutedLifecycle,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';

export type LifecycleResult = CanopyInstructionResult<'core.chat.update'>;

/**
 * The parsed command when the daemon chat host serves it whole, else
 * undefined: the command then stays with the in-process adapter. The pure
 * policy lives in desktop-shared; this adds main's retired-scope, workspace
 * registry and captured-command checks.
 */
export function daemonRoutedLifecycle(
  operation: LifecycleInstruction,
  raw: unknown,
  workspaceType: ChatLifecycleWorkspaceType = getWorkspaceType,
): DaemonRoutedLifecycle | undefined {
  const routed = parsedChatLifecycle(operation, raw);
  if (!routed) return undefined;
  const { projectId, worktreeId } = routed.params;
  if (
    chatLifecycleScopeReserved(projectId, worktreeId) ||
    retiredChatScopeReason(projectId, worktreeId) !== null
  )
    return undefined;
  // Archive IPC already resolved the manifest. The registry can be cold
  // or stale and must not select a different host for the paired command.
  const archiveHost = capturedArchiveHost(routed.params);
  if (archiveHost === 'in_process') return undefined;
  if (archiveHost !== 'daemon') {
    const type = workspaceType(projectId);
    if (type === null || !CHAT_LIFECYCLE_ROUTED_WORKSPACE_TYPES.has(type))
      return undefined;
  }
  if (capturedChatCommandRunsInMain()) return undefined;
  return chatLifecycleActionServed(routed) ? routed : undefined;
}

/** The daemon's side of a routed chat lifecycle command; tests inject one. */
export interface DaemonChatLifecycleWrites {
  write(
    routed: DaemonRoutedLifecycle,
    attempt: AgentHostWriteAttempt,
    signal?: AbortSignal,
    metadata?: CanopyRequestMetadata,
  ): Promise<LifecycleResult>;
}

export interface ChatLifecycleRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly daemon?: DaemonChatLifecycleWrites;
  readonly platform?: () => PlatformOperatingSystem | null;
  /** The workspace registry's type lookup by default; tests inject one. */
  readonly workspaceType?: ChatLifecycleWorkspaceType;
  /** The command keys the in-process adapter binds, shared across both sides. */
  readonly fingerprints?: ChatCommandKeyFingerprints;
}

const daemonSession = (): Promise<ElectronDaemonClient> =>
  openDaemonChatSession('electron-main:chat-lifecycle', ['core.chat.write']);
/** The daemon session a routed chat lifecycle write is sent on. */
export type ChatLifecycleDaemonSession = () => Promise<ElectronDaemonClient>;

/**
 * Lifecycle writes on a daemon session. A write whose caller or session is
 * already gone is never sent, so it fails as cancelled and nothing ran.
 * Once sent, a session that closes before the reply arrives (the connection
 * fence answers cancelled) leaves the daemon free to commit, so that is an
 * unknown outcome.
 */
export function daemonChatLifecycleWrites(
  session: ChatLifecycleDaemonSession,
): DaemonChatLifecycleWrites {
  return {
    write: async (routed, attempt, signal, metadata) => {
      const client = await session();
      attempt.markReached();
      if (signal?.aborted || client.signal.aborted)
        throw new CanopyClientError({
          kind: 'cancelled',
          message: 'The chat command was cancelled before it was sent.',
          retry: { kind: 'never' },
        });
      attempt.markDispatched();
      const options = { signal, metadata };
      try {
        switch (routed.operation) {
          case 'core.chat.create':
            return await client.instruction(
              'core.chat.create',
              routed.params,
              options,
            );
          case 'core.chat.update':
            return await client.instruction(
              'core.chat.update',
              routed.params,
              options,
            );
          case 'core.chat.archive':
            return await client.instruction(
              'core.chat.archive',
              routed.params,
              options,
            );
          case 'core.chat.delete':
            return await client.instruction(
              'core.chat.delete',
              routed.params,
              options,
            );
          case 'core.chat.fork':
            return await client.instruction(
              'core.chat.fork',
              routed.params,
              options,
            );
        }
      } catch (error) {
        if (client.signal.aborted) throw new CanopyOutcomeUnknownError();
        throw error;
      }
    },
  };
}

/** Electron main's chat lifecycle writes on its proven-peer daemon session. */
export const electronDaemonChatLifecycleWrites: DaemonChatLifecycleWrites =
  daemonChatLifecycleWrites(daemonSession);

/**
 * Whether a failure after dispatch was this process giving up on the reply
 * (caller cancel, local deadline, session teardown) rather than the daemon's
 * answer. Nothing tells the daemon, which may still commit.
 */
export function abandonedAfterDispatch(
  error: unknown,
  signal: AbortSignal,
): boolean {
  if (error instanceof CanopyOutcomeUnknownError) return false;
  const { kind } = toCanopyClientError(error).payload;
  return signal.aborted || kind === 'cancelled' || kind === 'deadline_exceeded';
}

export async function stageChatVisualOnDaemon(
  params: CoreChatVisualStageParams,
  context: CanopyHandlerContext,
): Promise<CoreChatVisualStageResult> {
  try {
    return await runAgentHostWrite({
      operation: 'core.chat.visual.stage',
      daemon: async (attempt) => {
        const client = await daemonSession();
        attempt.markReached();
        if (context.signal.aborted || client.signal.aborted)
          throw new CanopyClientError({
            kind: 'cancelled',
            message: 'Visual staging was cancelled.',
            retry: { kind: 'never' },
          });
        attempt.markDispatched();
        context.markDispatched?.();
        try {
          return await client.instruction('core.chat.visual.stage', params, {
            signal: context.signal,
            metadata: params._meta,
          });
        } catch (error) {
          if (
            client.signal.aborted ||
            abandonedAfterDispatch(error, context.signal)
          )
            throw new CanopyOutcomeUnknownError();
          throw error;
        }
      },
    });
  } catch (error) {
    if (error instanceof CanopyOutcomeUnknownError) throw error;
    throw typedChatDaemonError(error);
  }
}

/** Where chat lifecycle commands run: the injected route, else the compiled one. */
export function resolveChatLifecycleRoute(
  options: ChatLifecycleRouteOptions = {},
): () => AgentHostRoute {
  return resolveDaemonChatRoute(DAEMON_CHAT_LIFECYCLE_PLATFORMS, options);
}

/** The routed command when the daemon serves it for this caller, else undefined. */
export function admittedLifecycle(
  operation: LifecycleInstruction,
  raw: unknown,
  workspaceType: ChatLifecycleWorkspaceType | undefined,
  caller?: CanopyCallerDescriptor,
): DaemonRoutedLifecycle | undefined {
  const routed = daemonRoutedLifecycle(operation, raw, workspaceType);
  if (!routed) return undefined;
  if (
    routed.operation === 'core.chat.create' ||
    (routed.operation === 'core.chat.update' &&
      routed.params.action.type !== 'chat.mark_archive_read' &&
      routed.params.action.type !== 'chat.mark_all_archives_read')
  )
    return routed;
  return isDaemonRoutableCaller(caller) ? routed : undefined;
}

/** Whether a lifecycle command would go to the daemon under these options. */
export function chatLifecycleRoutesToDaemon(
  options: ChatLifecycleRouteOptions = {},
): (
  operation: LifecycleInstruction,
  raw: unknown,
  caller?: CanopyCallerDescriptor,
) => boolean {
  const route = resolveChatLifecycleRoute(options);
  return (operation, raw, caller) =>
    route() === 'daemon' &&
    admittedLifecycle(operation, raw, options.workspaceType, caller) !==
      undefined;
}
