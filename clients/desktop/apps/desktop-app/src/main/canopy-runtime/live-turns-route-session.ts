import { runAgentHostWrite } from '@canopy/core-client';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type {
  ChatQueueUpdatedEvent,
  ChatResumeStoppedTurnRequest,
  McpQuestionAnswer,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_TURN_LAUNCH_BILLING_REVISION,
  CORE_CHAT_QUESTION_RESPOND_COMMAND_REVISION,
  CORE_CHAT_QUESTION_RESPOND_SCHEMA_REVISION,
} from '@canopy/protocol/canopy-core';
import type {
  CanopyInstructionHandlerMap,
  CanopyQueryHandlerMap,
  CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  daemonChatRouteSession,
  typedChatDaemonError,
  type DaemonChatSessionOpener,
} from './daemon-chat-session';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';

export type Handlers = CanopyInstructionHandlerMap<CanopyHandlerContext> &
  CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS &
      typeof CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS
  >;

export type Queries = CanopyQueryHandlerMap<CanopyHandlerContext>;

export type Session = Pick<ElectronDaemonClient, 'instruction' | 'query'>;

export interface ChatLiveTurnRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly session?: () => Promise<Session>;
  readonly openSession?: DaemonChatSessionOpener;
}

export interface DaemonChatQueueRead {
  readonly snapshots: ChatQueueUpdatedEvent[];
  readonly unreadChatIds: readonly string[];
}

export interface DaemonChatRunningWork {
  readonly runningChatIds: readonly string[];
  readonly backgroundWorkChatIds: readonly string[];
}

export function daemonBackgroundWorkChatIds(
  result: Awaited<ReturnType<Queries['core.chat.queue.snapshot.get']>>,
): readonly string[] {
  if (result.backgroundWork === undefined)
    throw new Error(
      'The background service did not say whether commands are still running.',
    );
  return result.backgroundWork.map(({ chatId }) => chatId);
}

export const daemonRunningWork = (
  result: Awaited<ReturnType<Queries['core.chat.queue.snapshot.get']>>,
): DaemonChatRunningWork => ({
  runningChatIds: (result.runningTurns ?? []).map(({ chatId }) => chatId),
  backgroundWorkChatIds: daemonBackgroundWorkChatIds(result),
});

export const daemonSession = (
  options: ChatLiveTurnRouteOptions,
  read = false,
): Promise<Session> =>
  daemonChatRouteSession(options, 'electron-main:chat-live-turns', read);

export function daemonWrite<T>(
  operation: string,
  options: ChatLiveTurnRouteOptions,
  send: (client: Session) => Promise<T>,
  open: () => Promise<Session> = () => daemonSession(options),
): Promise<T> {
  return runAgentHostWrite({
    operation,
    daemon: async (attempt) => {
      const client = await open();
      attempt.markReached();
      attempt.markDispatched();
      return send(client);
    },
  }).catch((error: unknown) => {
    throw typedChatDaemonError(error);
  });
}

interface ManifestSession extends Session {
  readonly manifest?: Pick<ElectronDaemonClient['manifest'], 'schemaRevisions'>;
}

export const readsResumeBilling = ({ manifest }: ManifestSession): boolean =>
  (manifest?.schemaRevisions?.get('core.chat.turn.launch') ?? 1) >=
  CORE_CHAT_TURN_LAUNCH_BILLING_REVISION;

interface RoutedScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

export function questionScope(
  { manifest }: ManifestSession,
  { workspaceId, worktreeId }: RoutedScope,
): RoutedScope {
  if (
    (manifest?.schemaRevisions?.get('core.chat.question.respond') ?? 1) <
    CORE_CHAT_QUESTION_RESPOND_SCHEMA_REVISION
  )
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        "The background service is out of date and can't tell which workspace this question is in. The question is still open.",
      details: { reason: 'unserved', unsupported: ['scope'] },
      retry: { kind: 'never' },
    });
  return canonicalDaemonRoutedChatScope({ workspaceId, worktreeId });
}

export function assertTakesAsyncAnswer({ manifest }: ManifestSession): void {
  if (
    (manifest?.schemaRevisions?.get('core.chat.question.respond') ?? 1) >=
    CORE_CHAT_QUESTION_RESPOND_COMMAND_REVISION
  )
    return;
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "The background service is out of date and can't take this answer. The question is still open.",
    details: { reason: 'unserved', unsupported: ['commandId'] },
    retry: { kind: 'never' },
  });
}

export function assertDispatchedQuestion(
  operation: string,
  params: object,
): void {
  if (operation !== 'core.chat.question.respond') return;
  const mainOnly = ['pairedSender', 'launchIntent', 'mainHosted'].filter(
    (field) => Reflect.get(params, field) !== undefined,
  );
  if (mainOnly.length > 0)
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the desktop app itself sets these answer fields.',
      details: { reason: 'main_only_fields', unsupported: mainOnly },
      retry: { kind: 'never' },
    });
  if (Reflect.get(params, 'scope') === undefined)
    throw canopyInvalidArgumentError('Name the workspace of the question.');
}

export function questionScopes(
  chats: readonly {
    readonly projectId: string;
    readonly worktreeId: string;
  }[],
): Iterable<RoutedScope> {
  return new Map(
    chats.map(({ projectId, worktreeId }) => {
      const scope = canonicalDaemonRoutedChatScope({
        workspaceId: projectId,
        worktreeId,
      });
      return [`${scope.workspaceId}\n${scope.worktreeId}`, scope] as const;
    }),
  ).values();
}

export const QUESTION_NOT_FOUND = {
  kind: 'not_found',
  message: 'The question was not found.',
  retry: { kind: 'never' },
} as const;

export function questionOpenTwice(dismissing: boolean): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.question.invalidState',
    message: dismissing
      ? 'This question is open in more than one workspace, so it was not dismissed.'
      : "Couldn't send your answer because this question is open in more than one workspace.",
    retry: { kind: 'never' },
  });
}

export interface QuestionByRequestId {
  readonly requestId: string;
  readonly answers?: readonly McpQuestionAnswer[];
  readonly chats: readonly { projectId: string; worktreeId: string }[];
  readonly remote?: boolean;
  readonly settlePaired?: () => Promise<void>;
}

export type ResumedChatTurn = Pick<
  ChatResumeStoppedTurnRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'userMessageId' | 'billing'
>;

export interface LiveTurnParams {
  scope?: { workspaceId: string; worktreeId: string };
  commandId?: string;
  chatId?: string;
  action?: string;
}
