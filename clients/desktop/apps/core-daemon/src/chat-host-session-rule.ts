import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  fromPortableApprovalRule,
  InvalidPortableApprovalTargetError,
} from '@canopy/core-runtime/node/agent/approvals';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import type { ApprovalRule } from '@canopy/protocol/approval-policy';
import {
  CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS,
  type CanopySchemaOutput,
  type CoreChatSessionRuleAddParamsSchema,
  type CoreChatSessionRuleAddResultSchema,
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
import {
  saveChatSessionRule,
  type ChatSessionRuleSave,
} from './chat-session-rules';

export const DAEMON_CHAT_SESSION_RULE_MODULE = 'core.daemon.chat-session-rule';

export const DAEMON_CHAT_SESSION_RULE_OPERATIONS = [
  'core.chat.sessionRule.add',
] as const;

type Params = CanopySchemaOutput<typeof CoreChatSessionRuleAddParamsSchema>;
type Result = CanopySchemaOutput<typeof CoreChatSessionRuleAddResultSchema>;

function storedRuleOf(rule: Params['rule']): ApprovalRule {
  const { target } = rule;
  const named =
    target.kind === 'command'
      ? target.pattern
      : target.kind === 'mcp'
        ? target.server
        : target.kind === 'network'
          ? target.host
          : target.kind === 'tool'
            ? target.toolName
            : target.kind === 'browser-upload'
              ? target.origin
              : undefined;
  if (named?.trim() === '')
    throw canopyInvalidArgumentError('The approval rule names no target.');
  try {
    return fromPortableApprovalRule(rule);
  } catch (error) {
    if (error instanceof InvalidPortableApprovalTargetError)
      throw canopyInvalidArgumentError(error.message);
    throw error;
  }
}

export function createDaemonChatSessionRuleModule(
  options: Pick<
    DaemonChatIngestModuleOptions,
    'dataRoot' | 'ownership' | 'getRepository' | 'admit'
  >,
): RuntimeModule {
  const add = async (
    params: Params,
    context: CanopyHandlerContext,
  ): Promise<Result> => {
    const refusal = ownershipRefusal(options.ownership);
    if (refusal) throw refusal;
    if (context.caller.interfaceKind !== 'desktop')
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Only this computer adds an approval rule to a chat.',
        retry: { kind: 'never' },
      });
    const { chatId } = params;
    if (
      params._meta.idempotencyKey !== `session-rule:${chatId}:${params.rule.id}`
    )
      throw canopyInvalidArgumentError(
        'The idempotency key does not match the rule.',
      );
    const { projectId, worktreeId } = params.scope;
    try {
      validateChatScopeIds(projectId, worktreeId);
    } catch {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    assertScopeServed({ projectId, worktreeId });
    const rule = storedRuleOf(params.rule);
    let saved: ChatSessionRuleSave = 'chat_missing';
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, {
        workspaceId: projectId,
        worktreeId,
      });
      const repository = options.getRepository();
      if (!repository)
        throw daemonChatExecutionUncomposed('The chat host is not composed.');
      saved = await saveChatSessionRule(
        repository,
        { projectId, worktreeId, chatId },
        rule,
      );
    } catch (error) {
      translateChatReadError(error, 'list');
    }
    if (saved === 'rule_conflict')
      throw canopyInvalidArgumentError(
        'Another approval rule of this chat has this id.',
      );
    if (saved === 'chat_missing')
      throw new CanopyOperationError({
        kind: 'not_found',
        code: 'core.chat.ingest.chatNotFound',
        message: 'The chat was not found in this scope.',
        retry: { kind: 'never' },
      });
    return { saved: true };
  };

  const built = defineRuntimeModule({
    name: DAEMON_CHAT_SESSION_RULE_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.sessionRule.add':
          CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS['core.chat.sessionRule.add'],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: { 'core.chat.sessionRule.add': add },
      streams: {},
    },
  });
  return options.admit ? options.admit(built) : built;
}
