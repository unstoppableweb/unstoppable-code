import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { createLabsChoicesBotsGate } from '@canopy/core-runtime/node/bots/labs-gate';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_BOT_DECISION_INSTRUCTION_DEFINITIONS,
  type CoreChatBotDecisionOverrideResult,
} from '@canopy/protocol/canopy-core';
import { planBotDecisionOverride } from '@canopy/protocol/bot-decisions';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  assertDerivedChatStorageConfined,
  translateChatReadError,
} from './chat-host-reads';
import { daemonChatExecutionUncomposed } from './chat-host-sessions';

/**
 * CAN-9199 L2-2 (CAN-10156): `core.chat.botDecision.override`, Electron
 * main's `bots:decision-override` committed in one chat-state transaction
 * over the full transcript (`planBotDecisionOverride`, shared with main).
 * Admission before any I/O: ownership rows, a desktop caller, valid confined
 * ids; any non-Bot scope answers `not-found` unread. It checks the `bots` Labs
 * gate but not the Bot modes switch: main's IPC checks that, and it is the
 * only entry (the relay refuses `core.chat.botDecision.*` as admin).
 */

export const DAEMON_CHAT_BOT_DECISION_MODULE = 'core.daemon.chat-bot-decision';

export const DAEMON_CHAT_BOT_DECISION_OPERATIONS = [
  'core.chat.botDecision.override',
] as const;

export interface DaemonChatBotDecisionModuleOptions {
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  /** The chat repository the Override commits through. */
  readonly getRepository: () => ChatStateV2Repository | undefined;
  /** The `bots` Labs gate; the data root's Labs files by default. */
  readonly isBotsEnabled?: () => Promise<boolean>;
  /** The scope's storage confinement; the data root's by default. */
  readonly confine?: (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }) => Promise<void>;
  readonly now?: () => number;
  /** The host's admission around the module (scope deletion fences). */
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
}

function denied(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message,
    retry: { kind: 'never' },
  });
}

export function createDaemonChatBotDecisionModule(
  options: DaemonChatBotDecisionModuleOptions,
): RuntimeModule {
  const now = options.now ?? Date.now;
  const confine =
    options.confine ??
    ((scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    }): Promise<void> =>
      assertDerivedChatStorageConfined(options.dataRoot, scope));
  const isBotsEnabled =
    options.isBotsEnabled ??
    createLabsChoicesBotsGate(options.dataRoot).refresh;

  const override = async (
    params: {
      readonly scope: { workspaceId: string; worktreeId: string };
      readonly chatId: string;
      readonly toolUseId: string;
    },
    context: CanopyHandlerContext,
  ): Promise<CoreChatBotDecisionOverrideResult> => {
    // Literal rows: neither chat row is platform-scoped (CAN-7524 golden).
    const namespace = !evaluateStorageWrite(
      'chat_storage_v2',
      'daemon',
      options.ownership,
    ).allowed
      ? 'chat_storage_v2'
      : !evaluateStorageWrite(
            'chat_storage_manifests',
            'daemon',
            options.ownership,
          ).allowed
        ? 'chat_storage_manifests'
        : null;
    if (namespace)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          'The daemon does not own chat storage under the current ownership rows.',
        details: { reason: 'ownership', namespace },
        retry: { kind: 'never' },
      });
    if (context.caller.interfaceKind !== 'desktop')
      throw denied('Only this computer can override a Bot decision.');
    const scope = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
    };
    try {
      validateChatScopeIds(scope.projectId, scope.worktreeId);
    } catch {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    if (!isValidId(params.chatId))
      throw canopyInvalidArgumentError('Invalid chat identifier.');
    if (!(await isBotsEnabled())) return { status: 'unavailable' };
    // Only a Bot's chat records decisions; nothing else is read.
    if (!isBotProjectId(scope.projectId)) return { status: 'not-found' };
    try {
      await confine(params.scope);
    } catch (error) {
      translateChatReadError(error, 'list');
    }
    const repository = options.getRepository();
    if (!repository)
      throw daemonChatExecutionUncomposed('The chat host is not composed.');
    let result: CoreChatBotDecisionOverrideResult = { status: 'not-found' };
    // No mutation ID: the scan in the transaction is the idempotency check,
    // and a recorded ID would skip it and answer a repeat as not found.
    await repository.transactWith(
      scope,
      (current) => {
        const tab = current.tabsFile.tabs.find(
          ({ id }) => id === params.chatId,
        );
        if (!tab) {
          result = { status: 'not-found' };
          return [];
        }
        const plan = planBotDecisionOverride(
          tab.messages,
          params.toolUseId,
          now(),
        );
        result = plan.result;
        return plan.message
          ? [
              {
                type: 'message.upserted',
                chatId: params.chatId,
                message: plan.message,
              },
            ]
          : [];
      },
      {
        source: 'renderer-command',
        chatIds: [params.chatId],
        fullTranscript: true,
      },
    );
    return result;
  };

  const built = defineRuntimeModule({
    name: DAEMON_CHAT_BOT_DECISION_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.botDecision.override':
          CORE_CHAT_BOT_DECISION_INSTRUCTION_DEFINITIONS[
            'core.chat.botDecision.override'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.botDecision.override': override,
      },
      streams: {},
    },
  });
  return options.admit ? options.admit(built) : built;
}
