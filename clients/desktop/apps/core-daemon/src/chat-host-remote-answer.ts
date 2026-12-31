import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { planRemoteAnswer } from '@canopy/core-runtime/node/chat/state/lib/remote-turn-input';
import {
  CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS,
  type CanopySchemaOutput,
  type CoreChatRemoteAnswerRecordParamsSchema,
  type CoreChatRemoteAnswerRecordResultSchema,
} from '@canopy/protocol/canopy-core';
import {
  ownershipRefusal,
  type DaemonChatIngestModuleOptions,
} from './chat-host-ingest';
import { assertScopeServed } from './chat-host-lifecycle';
import {
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import { daemonChatExecutionUncomposed } from './chat-host-sessions';

export const DAEMON_CHAT_REMOTE_ANSWER_MODULE =
  'core.daemon.chat-remote-answer';

export const DAEMON_CHAT_REMOTE_ANSWER_OPERATIONS = [
  'core.chat.remoteAnswer.record',
] as const;

type Params = CanopySchemaOutput<typeof CoreChatRemoteAnswerRecordParamsSchema>;
type Result = CanopySchemaOutput<typeof CoreChatRemoteAnswerRecordResultSchema>;

export function createDaemonChatRemoteAnswerModule(
  options: Pick<
    DaemonChatIngestModuleOptions,
    'dataRoot' | 'ownership' | 'getRepository' | 'admit'
  >,
): RuntimeModule {
  const record = async (
    params: Params,
    context: CanopyHandlerContext,
  ): Promise<Result> => {
    const refusal = ownershipRefusal(options.ownership);
    if (refusal) throw refusal;
    if (context.caller.interfaceKind !== 'desktop')
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: "Only this computer records another computer's answer.",
        retry: { kind: 'never' },
      });
    const { chatId, requestId } = params;
    if (params._meta.idempotencyKey !== `remote-answer:${chatId}:${requestId}`)
      throw canopyInvalidArgumentError(
        'The idempotency key does not match the answer.',
      );
    const { projectId, worktreeId } = params.scope;
    const scope = { projectId, worktreeId };
    try {
      validateChatScopeIds(projectId, worktreeId);
    } catch {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    assertScopeServed(scope);
    let found = true;
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, {
        workspaceId: projectId,
        worktreeId,
      });
      const repository = options.getRepository();
      if (!repository)
        throw daemonChatExecutionUncomposed('The chat host is not composed.');
      await repository.transactWith(
        scope,
        (current) => {
          const planned = planRemoteAnswer(current, chatId, requestId);
          found = planned !== undefined;
          return planned ?? [];
        },
        {
          source: 'provider',
          mutationId: params._meta.idempotencyKey,
          chatIds: [chatId],
        },
      );
    } catch (error) {
      translateChatReadError(error, 'list');
    }
    if (!found)
      throw new CanopyOperationError({
        kind: 'not_found',
        code: 'core.chat.ingest.chatNotFound',
        message: 'The chat was not found in this scope.',
        retry: { kind: 'never' },
      });
    return { recorded: true };
  };

  const built = defineRuntimeModule({
    name: DAEMON_CHAT_REMOTE_ANSWER_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.remoteAnswer.record':
          CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS[
            'core.chat.remoteAnswer.record'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: { 'core.chat.remoteAnswer.record': record },
      streams: {},
    },
  });
  return options.admit ? options.admit(built) : built;
}
