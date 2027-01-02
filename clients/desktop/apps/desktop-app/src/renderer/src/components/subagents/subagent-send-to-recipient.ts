import { isLiveSubagentStatus } from '@canopy/agent-transcript';
import type { SubagentRecipient, SubagentTree } from '@canopy/ui-shared';
import type {
  SubagentCommandResult,
  SubagentMessageResult,
} from '@canopy/ui-app/subagents';
import { useChatStore } from '@/stores/chatStore';
import { extractIpcErrorMessage } from '@/lib/errors';
import { revealWorktreeChatPanel } from '@/lib/panels/plan-panel-open';
import { openSubagentChatPanel } from '@/lib/panels/subagent-panel-open';
import {
  useSubagentComposerStore,
  subagentDraftKey,
} from '@canopy/ui-app/subagents';
import { messageManagedSubagent } from './subagent-commands';
import type { SubagentHostScope } from './subagent-scope';

export interface SendToSubagentRecipientRequest {
  readonly scope: SubagentHostScope;
  readonly rootChatId: string;
  readonly tree: SubagentTree;
  readonly recipient: SubagentRecipient;
  readonly text: string;
}

export interface SendToSubagentRecipientOptions {
  readonly createOperationId?: () => string;
}

const RECIPIENT_UNAVAILABLE_ERROR = 'This recipient is no longer available.';
const ROOT_SEND_FAILED_ERROR = "Couldn't send a message to the root chat.";
const RECIPIENT_QUEUE_FAILED_ERROR =
  "Couldn't queue a message for this recipient.";

export async function sendToSubagentRecipient(
  request: SendToSubagentRecipientRequest,
  options: SendToSubagentRecipientOptions = {},
): Promise<SubagentCommandResult> {
  const { recipient, scope, rootChatId, tree, text } = request;

  if (recipient.kind === 'root') {
    if (recipient.id !== rootChatId || tree.root.id !== rootChatId) {
      return { ok: false, error: RECIPIENT_UNAVAILABLE_ERROR };
    }
    let uncertain = false;
    let preDispatchRejected = false;
    let dispatchRejected = false;
    try {
      await useChatStore.getState().sendMessage(
        text,
        undefined,
        {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          chatId: rootChatId,
        },
        undefined,
        {
          throwOnDispatchFailure: true,
          onDispatchUncertain: () => {
            uncertain = true;
          },
          onPreDispatchRejected: (): void => {
            preDispatchRejected = true;
          },
          onDispatchRejected: (): void => {
            dispatchRejected = true;
          },
        },
      );
    } catch (error: unknown) {
      if (uncertain) return { ok: true };
      return {
        ok: false,
        error: extractIpcErrorMessage(error) || ROOT_SEND_FAILED_ERROR,
      };
    }
    if (preDispatchRejected || dispatchRejected) {
      return { ok: false, error: ROOT_SEND_FAILED_ERROR };
    }
    try {
      revealWorktreeChatPanel(scope, rootChatId);
    } catch {}
    return { ok: true };
  }

  if (recipient.kind !== 'ancestor') {
    return { ok: false, error: RECIPIENT_UNAVAILABLE_ERROR };
  }
  const parent = tree.nodes.get(recipient.id);
  if (!parent || parent.kind !== 'managed' || !recipient.canMessage) {
    return { ok: false, error: RECIPIENT_UNAVAILABLE_ERROR };
  }

  if (isLiveSubagentStatus(parent.status)) {
    try {
      const key = subagentDraftKey(rootChatId, parent.id);
      const store = useSubagentComposerStore.getState();
      store.ensureDraft(key, parent.id);
      store.enqueueDraft(key, text);
    } catch (error: unknown) {
      return {
        ok: false,
        error: extractIpcErrorMessage(error) || RECIPIENT_QUEUE_FAILED_ERROR,
      };
    }
  } else {
    let result: SubagentMessageResult;
    try {
      result = await messageManagedSubagent(scope, rootChatId, parent.id, {
        operation: 'follow_up',
        message: text,
        operationId:
          options.createOperationId?.() ?? globalThis.crypto.randomUUID(),
      });
    } catch (error: unknown) {
      return {
        ok: false,
        error: extractIpcErrorMessage(error) || RECIPIENT_UNAVAILABLE_ERROR,
      };
    }
    if (!result.ok) {
      return {
        ok: false,
        error: result.error || RECIPIENT_UNAVAILABLE_ERROR,
      };
    }
  }

  try {
    await openSubagentChatPanel(scope, {
      rootChatId,
      subagentId: parent.id,
      subagentKind: parent.kind,
      title: parent.title,
    });
  } catch {}
  return { ok: true };
}
