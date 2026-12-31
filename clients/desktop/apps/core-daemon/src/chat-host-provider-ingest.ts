import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { endedChildToolParents } from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import { isConfinementError } from '@canopy/core-runtime/node/chat/storage/confined-fs';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  CORE_CHAT_INGEST_GRANT,
  CORE_CHAT_PROVIDER_EVENT_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { assertDerivedChatStorageConfined } from './chat-host-reads';
import { requireDaemonChatWriter } from './chat-host-scope';
import {
  type DaemonChatMainHosted,
  type HeldMainHostedTurn,
  type MainHostedTurnKey,
  waitForMainHostedEnd,
  type PromptAcceptance,
  type PromptAccepted,
} from './chat-turn-main-hosted';
import { namedWakeEnd } from './chat-turn-frame-writer';

const definitions = CORE_CHAT_PROVIDER_EVENT_INSTRUCTION_DEFINITIONS;
export const DAEMON_CHAT_PROVIDER_INGEST_OPERATIONS = [
  'core.chat.providerEvent.ingest',
  'core.chat.turn.endInProcess',
  'core.chat.turn.promptStart',
] as const satisfies readonly (keyof typeof definitions)[];

type Refusal =
  | 'core.chat.ingest.turnNotHeld'
  | 'core.chat.ingest.daemonOwnsTurn'
  | 'core.chat.providerEvent.frameKindUnserved'
  | 'core.chat.providerEvent.chatStartUnsupported';

function refused(code: Refusal): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code,
    message: 'The chat turn cannot accept this event.',
    retry: { kind: 'never' },
  });
}

const keyConflict = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'conflict',
    message: 'This event key already identifies another frame.',
    retry: { kind: 'never' },
  });

function acceptedPrompt(
  data: unknown,
):
  | { readonly messageId: unknown; readonly startDeferred: boolean }
  | undefined {
  if (
    !isRecord(data) ||
    data.type !== 'canopy_user_prompt_accepted' ||
    'canopy_staged_user_prompt' in data
  )
    return undefined;
  const start = data.canopy_claims_chat_start;
  if (start !== undefined && start !== 'defer') return undefined;
  return {
    messageId: data.canopy_turn_user_message_id,
    startDeferred: start === 'defer',
  };
}

const CODEX_PROOFS: readonly unknown[] = [
  'turn.started',
  'item.started',
  'item.completed',
  'turn.completed',
];

function promptProof(
  data: unknown,
): Pick<PromptAcceptance, 'codexThreadId'> | undefined {
  if (!isRecord(data)) return undefined;
  if (data.type === 'codex')
    return isRecord(data.event) &&
      CODEX_PROOFS.includes(data.event.type) &&
      data.event.status !== 'interrupted' &&
      typeof data.event.thread_id === 'string'
      ? { codexThreadId: data.event.thread_id }
      : undefined;
  return (data.type === 'canopy_assistant_patch' && data.role !== 'system') ||
    (data.type === 'assistant' &&
      typeof data.parent_tool_use_id !== 'string') ||
    (data.type === 'result' &&
      data.subtype === 'success' &&
      data.is_error === false)
    ? {}
    : undefined;
}

function answered(
  result: Awaited<ReturnType<HeldMainHostedTurn['writerRun']['ingest']>>,
  data: unknown,
): { readonly outcome: 'applied' | 'activity-only' | 'not-applied' } {
  if (result.outcome !== 'refused') return { outcome: result.outcome };
  switch (result.reason) {
    case 'key_conflict':
      throw keyConflict();
    case 'frame_kind_not_served':
      if (result.kind === 'identity_mismatch')
        throw refused('core.chat.ingest.turnNotHeld');
      if (
        result.kind === 'host_only' &&
        isRecord(data) &&
        data.type === 'canopy_user_prompt_accepted' &&
        (data.canopy_claims_chat_start === true ||
          data.canopy_claims_chat_start === 'defer')
      )
        throw refused('core.chat.providerEvent.chatStartUnsupported');
      throw refused('core.chat.providerEvent.frameKindUnserved');
    case 'chat_start_unsupported':
      throw refused('core.chat.providerEvent.chatStartUnsupported');
    case 'turn_not_held':
      throw refused('core.chat.ingest.turnNotHeld');
    case 'daemon_owns_turn':
      throw refused('core.chat.ingest.daemonOwnsTurn');
    default:
      throw refused('core.chat.providerEvent.frameKindUnserved');
  }
}

export function createDaemonChatProviderIngestModule(options: {
  readonly mainHosted?: DaemonChatMainHosted;
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly admit: (module: RuntimeModule) => RuntimeModule;
}): RuntimeModule {
  const { mainHosted } = options;
  function peer(context: CanopyHandlerContext, key: string): string {
    if (
      !context.lease ||
      context.caller.interfaceKind !== 'desktop' ||
      !context.caller.grants.includes(CORE_CHAT_INGEST_GRANT)
    )
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'A desktop chat lease is required.',
        retry: { kind: 'never' },
      });
    if (
      context.metadata.idempotencyKey !== undefined &&
      context.metadata.idempotencyKey !== key
    )
      throw canopyInvalidArgumentError(
        'The event key does not match the request.',
      );
    requireDaemonChatWriter(options.ownership);
    return context.lease.leaseId;
  }
  function unheld(key: MainHostedTurnKey): never {
    mainHosted?.writer.countUnheld();
    throw refused(
      mainHosted?.daemonOwns(key)
        ? 'core.chat.ingest.daemonOwnsTurn'
        : 'core.chat.ingest.turnNotHeld',
    );
  }
  async function answeredBefore(
    key: MainHostedTurnKey,
    frame: {
      readonly data: unknown;
      readonly mutationId: string;
      readonly turnUserMessageId: string;
    },
    signal: AbortSignal,
  ): Promise<PromptAccepted | undefined> {
    const { data, mutationId, turnUserMessageId: messageId } = frame;
    if (acceptedPrompt(data)?.messageId !== messageId && !promptProof(data))
      return undefined;
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, {
        workspaceId: key.scope.projectId,
        worktreeId: key.scope.worktreeId,
      });
    } catch {
      return undefined;
    }
    try {
      return await mainHosted?.acceptedBefore(
        key,
        messageId,
        mutationId,
        signal,
      );
    } catch (error) {
      if (isConfinementError(error)) return undefined;
      throw error;
    }
  }
  return options.admit(
    defineRuntimeModule({
      name: 'core.daemon.chat-provider-ingest',
      plane: 'core',
      definitions: {
        queries: {},
        instructions: {
          'core.chat.providerEvent.ingest':
            definitions['core.chat.providerEvent.ingest'],
          'core.chat.turn.endInProcess':
            definitions['core.chat.turn.endInProcess'],
          'core.chat.turn.promptStart':
            definitions['core.chat.turn.promptStart'],
        },
        streams: {},
      },
      handlers: {
        queries: {},
        streams: {},
        instructions: {
          'core.chat.providerEvent.ingest': async (params, context) => {
            const { scope, turnRunId, _meta, ...frame } = params;
            const lease = peer(context, _meta.idempotencyKey);
            if (frame.mutationId !== _meta.idempotencyKey)
              throw canopyInvalidArgumentError(
                'The event key must be its mutation ID.',
              );
            const key = { scope, turnRunId, chatId: frame.chatId };
            const run = mainHosted?.held(key, lease);
            const ended =
              !run &&
              frame.source === 'provider' &&
              frame.providerType === 'claude' &&
              frame.explicitStop === undefined &&
              (frame.botTurnOpeningMessageId ?? frame.turnUserMessageId) ===
                frame.turnUserMessageId
                ? endedChildToolParents(frame.data)
                : undefined;
            if (ended) {
              context.markDispatched?.();
              const closed = await mainHosted?.closeEndedChildTools(
                key,
                lease,
                {
                  messageId: frame.turnUserMessageId,
                  mutationId: frame.mutationId,
                  parentToolUseIds: ended,
                },
                context.signal,
              );
              if (closed === 'conflict') throw keyConflict();
              if (closed) return { outcome: closed };
            }
            const before = run
              ? undefined
              : await answeredBefore(key, frame, context.signal);
            if (before) return before;
            if (
              !run ||
              run.messageId !== frame.turnUserMessageId ||
              (frame.botTurnOpeningMessageId !== undefined &&
                run.messageId !== frame.botTurnOpeningMessageId)
            )
              return unheld(key);
            if (isRecord(frame.data) && 'transcriptPath' in frame.data)
              throw canopyInvalidArgumentError(
                'A terminal transcript path cannot be forwarded.',
              );
            if (run.wake) {
              if (
                frame.explicitStop !== undefined ||
                acceptedPrompt(frame.data) ||
                (isRecord(frame.data) &&
                  frame.data.canopy_turn_user_message_id !== undefined)
              )
                return unheld(key);
              const {
                turnUserMessageId: _anchor,
                botTurnOpeningMessageId: _opening,
                ...untagged
              } = frame;
              void [_anchor, _opening];
              context.markDispatched?.();
              return answered(
                await run.writerRun.ingest({
                  ...scope,
                  ...untagged,
                  data: namedWakeEnd(frame.data, run.turnRunId),
                }),
                frame.data,
              );
            }
            const prompt = acceptedPrompt(frame.data);
            if (
              prompt?.messageId === run.messageId &&
              frame.explicitStop === undefined
            ) {
              context.markDispatched?.();
              const accepted = await mainHosted?.acceptPrompt(run, {
                key: frame.mutationId,
                startDeferred: prompt.startDeferred,
              });
              return accepted ?? unheld(key);
            }
            context.markDispatched?.();
            const ingesting = run.writerRun.ingest({ ...scope, ...frame });
            const proof = promptProof(frame.data);
            const accepting =
              proof &&
              mainHosted
                ?.acceptPrompt(run, {
                  ...proof,
                  key: frame.mutationId,
                  stored: ingesting.then(
                    ({ outcome }) => outcome === 'applied',
                    () => false,
                  ),
                })
                .catch(() => undefined);
            const result = answered(await ingesting, frame.data);
            return { ...(await accepting), ...result };
          },
          'core.chat.turn.promptStart': async (params, context) => {
            const lease = peer(context, params._meta.idempotencyKey);
            const run = mainHosted?.held(params, lease);
            if (!run || !mainHosted || run.messageId !== params.userMessageId)
              return unheld(params);
            context.markDispatched?.();
            return {
              disposition: await mainHosted.promptStart(
                run,
                params._meta.deadlineAt,
              ),
            };
          },
          'core.chat.turn.endInProcess': async (params, context) => {
            const lease = peer(context, params._meta.idempotencyKey);
            if (mainHosted?.settled(params, lease))
              return { disposition: 'already_settled' as const };
            const run = mainHosted?.held(params, lease, 'end');
            if (!run || !mainHosted) return unheld(params);
            context.markDispatched?.();
            return {
              disposition: await waitForMainHostedEnd(
                mainHosted.settleMainHosted(run, params.outcome, false, {
                  promptNotHandedOver: params.promptNotHandedOver,
                  turnHandedNothingOver: params.turnHandedNothingOver,
                }),
                context.signal,
              ),
            };
          },
        },
      },
    }),
  );
}
