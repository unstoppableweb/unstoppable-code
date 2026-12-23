import { runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { CORE_CHAT_INGEST_GRANT } from '@canopy/protocol/canopy-core';
import {
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';
import type { ElectronDaemonClient } from './electron-daemon-host';

/*
 * CAN-6995 / CAN-9909 Z-ING-b: Electron main's host turn pauses (an
 * approval's open and close) follow the agent host route. In process, the
 * caller's own chat state service commits them, as before. Under the daemon
 * route main holds no chat writer, so each pause is sent to the daemon chat
 * host as `core.chat.turnPause.commit` on main's proven-peer session, with
 * the idempotency key its params determine, and never falls back: an
 * unreachable daemon or a lost reply rejects, so an approval's open fails
 * closed. One pause per chat is in flight at a time, so a chat's pauses
 * commit in the order main made them.
 */

const OPERATION = 'core.chat.turnPause.commit';

/** Every platform main's chat routes cover; the compiled rows decide the rest. */
export const DAEMON_CHAT_INGEST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({ darwin: true, linux: true, win32: true });

/** A host pause on a chat's turn, as main's approval waits report it. */
export interface ChatTurnPause {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly type: 'PauseOpened' | 'PauseClosed';
  readonly ownerKind: 'approval' | 'question';
  readonly ownerId: string;
  readonly turnId?: string;
}

export interface ChatTurnPauseRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  /** The daemon session; main's proven-peer one by default. */
  readonly session?: () => Promise<
    Pick<ElectronDaemonClient, 'instruction'> & {
      readonly signal?: AbortSignal;
    }
  >;
}

/** Each chat's last pause in flight, so the next waits for it. */
const tails = new Map<string, Promise<void>>();

async function sendPause(
  pause: ChatTurnPause,
  options: ChatTurnPauseRouteOptions,
): Promise<void> {
  const key = `pause:${pause.chatId}:${pause.turnId ?? ''}:${pause.ownerKind}:${pause.type}:${pause.ownerId}`;
  try {
    await runAgentHostWrite({
      operation: OPERATION,
      daemon: async (attempt) => {
        const client = await (
          options.session ??
          ((): Promise<ElectronDaemonClient> =>
            openDaemonChatSession('electron-main:chat-ingest', [
              CORE_CHAT_INGEST_GRANT,
            ]))
        )();
        attempt.markReached();
        attempt.markDispatched();
        try {
          return await client.instruction(OPERATION, {
            scope: { projectId: pause.projectId, worktreeId: pause.worktreeId },
            chatId: pause.chatId,
            type: pause.type,
            ownerKind: pause.ownerKind,
            ownerId: pause.ownerId,
            ...(pause.turnId !== undefined && { turnId: pause.turnId }),
            _meta: { idempotencyKey: key },
          });
        } catch (error) {
          if (client.signal?.aborted) throw new CanopyOutcomeUnknownError();
          throw error;
        }
      },
    });
  } catch (error) {
    if (error instanceof CanopyOutcomeUnknownError) throw error;
    throw typedChatDaemonError(error);
  }
}

/**
 * Commits a host pause: `inProcess` (the caller's chat state service) while
 * chats stay in process, else the daemon chat host's commit, one per chat at
 * a time.
 */
export function commitChatTurnPause(
  pause: ChatTurnPause,
  inProcess: (pause: ChatTurnPause) => Promise<void>,
  options: ChatTurnPauseRouteOptions = {},
): Promise<void> {
  if (
    resolveDaemonChatRoute(DAEMON_CHAT_INGEST_PLATFORMS, options)() !== 'daemon'
  )
    return inProcess(pause);
  const chat = JSON.stringify([
    pause.projectId,
    pause.worktreeId,
    pause.chatId,
  ]);
  const previous = tails.get(chat) ?? Promise.resolve();
  const sent = previous.then(
    () => sendPause(pause, options),
    () => sendPause(pause, options),
  );
  const settled = sent.then(
    () => undefined,
    () => undefined,
  );
  tails.set(chat, settled);
  void settled.then(() => {
    if (tails.get(chat) === settled) tails.delete(chat);
  });
  return sent;
}
