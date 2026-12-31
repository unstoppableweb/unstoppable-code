import { createHash, randomUUID } from 'node:crypto';
import { invalidAgentActionArguments } from '@canopy/agent-actions/tools/definition';
import type { CanopyDispatcher } from '@canopy/core-runtime';
import type {
  CanopyQueryDefinitionMap,
  CORE_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type {
  CanopyToolExecutorContext,
  CanopyToolTextResult,
} from './executor-ports';
import { setAutoArchiveSchema } from './input-schemas';
import type { CanopyToolCallerHost } from './session-operations';

type CanopyToolChatUpdateDispatcher = Pick<
  CanopyDispatcher<
    CanopyQueryDefinitionMap,
    Pick<typeof CORE_INSTRUCTION_DEFINITIONS, 'core.chat.update'>
  >,
  'instruction'
>;

export const CANOPY_TOOL_AUTO_ARCHIVE_PRINCIPAL_ID =
  'desktop-agent-auto-archive';

export async function setCanopyToolAutoArchive(
  dispatcher: CanopyToolChatUpdateDispatcher,
  host: CanopyToolCallerHost,
  chat: { projectId: string; worktreeId: string; chatId: string },
  enabled: boolean,
  call: { invocationId?: string } = {},
): Promise<void> {
  const commandId = `agent-auto-archive-${createHash('sha256')
    .update(JSON.stringify([chat.chatId, call.invocationId ?? randomUUID()]))
    .digest('hex')
    .slice(0, 40)}`;
  const result = await dispatcher.instruction(
    'core.chat.update',
    {
      projectId: chat.projectId,
      worktreeId: chat.worktreeId,
      commandId,
      action: {
        type: 'chat.patch_tab_settings',
        tabId: chat.chatId,
        patch: { autoArchive: enabled ? true : null },
      },
      _meta: { idempotencyKey: commandId },
    },
    {
      caller: {
        principalId: CANOPY_TOOL_AUTO_ARCHIVE_PRINCIPAL_ID,
        clientInstanceId: host.clientInstanceId,
        authorityId: host.authorityId,
        interfaceKind: 'mcp',
        grants: ['core.chat.write'],
      },
      metadata: { idempotencyKey: commandId },
    },
  );
  if (result.outcome !== 'applied' && result.outcome !== 'already_applied') {
    const reason = result.reason?.replace(/\.$/, '');
    throw new Error(
      `The auto-archive setting was ${result.outcome}${reason ? `: ${reason}` : ''}.`,
    );
  }
}

interface CanopyToolAutoArchiveHost {
  set(enabled: boolean, call: { invocationId?: string }): Promise<void>;
  deferral(): string | null;
}

export async function executeSetChatAutoArchive(
  rawArgs: unknown,
  host: CanopyToolAutoArchiveHost | null,
  context?: CanopyToolExecutorContext,
): Promise<CanopyToolTextResult> {
  const parsed = setAutoArchiveSchema.safeParse(rawArgs);
  if (!parsed.success) return invalidAgentActionArguments('SetChatAutoArchive');
  if (!host)
    return {
      text: 'SetChatAutoArchive is only available for chats.',
      isError: true,
    };
  const { enabled } = parsed.data;
  try {
    await host.set(enabled, {
      ...(context?.invocationId ? { invocationId: context.invocationId } : {}),
    });
  } catch (error) {
    return {
      text: error instanceof Error ? error.message : String(error),
      isError: true,
    };
  }
  const deferral = enabled ? host.deferral() : null;
  if (deferral !== null) return { text: deferral };
  return {
    text: enabled
      ? 'Auto-archive is enabled for this chat when the current agent turn completes.'
      : 'Auto-archive is disabled for this chat; it will stay open when the current agent turn completes.',
  };
}
