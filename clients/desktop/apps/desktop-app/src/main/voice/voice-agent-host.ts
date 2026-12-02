import { randomUUID } from 'node:crypto';
import { BRAND } from '@canopy/brand/current';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import {
  DEFAULT_VOICE_CONVERSATION_LIMITS,
  VoiceAgentUnavailableError,
  VoiceChatUnavailableError,
  type CoreVoiceConversationHost,
  type VoiceContextMessage,
  type VoiceModelRequest,
} from '@canopy/core-runtime/voice';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import { visibleMessageRawText } from '@canopy/desktop-shared/lib/chat-history-serialization';
import type {
  ChatCommandEnvelope,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  createChatCommandDispatchOptions,
  dispatchTrustedChatCommand,
} from '../canopy-runtime/core-chat-command-adapter';
import { getChatStateCommandPort } from '../ipc/chat-state';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readPreferencesFile } from '../lib/preferences-store';
import { readWorkspaceConfig } from '../lib/workspace-persistence';
import { createOrchestratorChatReads } from '../remote-control/host/hosted-chat-desktop';
import { readChatTurnStatus } from '../remote-control/host/hosted-orchestrator-desktop';
import { getChatStateService } from '../services/chat-state-service';
import { readHandoffReply } from '../voice-call/handoff-reply';
import { VoiceReplyModelUnavailableError } from '../voice-call/conversation';
import {
  resolveReplyModel,
  runReplyModel,
} from '../voice-call/provider-language-model';
import { voiceFeaturesEnabled } from './voice-features';

/** The longest a voice agent model run may take before it is abandoned. */
const MODEL_TIMEOUT_MS = 60_000;

const UNAVAILABLE_MESSAGE =
  "Your voice agent model can't answer right now. Check Settings, Voice.";

/** Who real work goes to in the chat at `target`. */
async function agentLabel(target: VoiceChatTarget): Promise<string> {
  if (
    target.projectId === APP_ADVISOR_PROJECT_ID ||
    isBotProjectId(target.projectId)
  )
    return 'the Orchestrator';
  const config = await readWorkspaceConfig(target.projectId).catch(() => null);
  return config?.type === 'cowork' ? 'the Work agent' : "the chat's agent";
}

/**
 * The chat's latest `limit` messages and earlier voice turns, oldest first,
 * as the agent sees them. Reads from the newest back and stops at `limit`.
 */
export function voiceContextMessages(
  messages: readonly PersistedChatMessage[],
  limit: number = DEFAULT_VOICE_CONVERSATION_LIMITS.contextMessages,
): VoiceContextMessage[] {
  const context: VoiceContextMessage[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (context.length >= limit) break;
    const message = messages[index];
    if (message === undefined) continue;
    if (message.role === 'system') {
      const turns = message.blocks.filter(
        (block) => block.type === 'voice_turn',
      );
      for (const block of turns.reverse()) {
        if (context.length >= limit) break;
        context.push({
          role: block.speaker === 'user' ? 'voice-user' : 'voice-agent',
          text: block.text,
        });
      }
      continue;
    }
    const text = visibleMessageRawText(message).trim();
    if (text.length > 0) context.push({ role: message.role, text });
  }
  return context.reverse();
}

/**
 * The desktop's side of voice mode's conversation (CAN-8468): the effects
 * `core.voice.agent.*` and `core.voice.handoff.*` need, over this
 * computer's chats. Voice turns commit through the chat state service; a
 * handoff is a normal `chat.send_message` through the chat command path
 * the composer uses, so the chat's approvals, model, billing and audit
 * apply; the voice agent's model runs through normal helper routing.
 */
export function createDesktopVoiceAgentHost(): CoreVoiceConversationHost {
  const reads = createOrchestratorChatReads('voice-mode');
  return {
    enabled: voiceFeaturesEnabled,
    productName: BRAND.displayName,
    async chatContext(target) {
      const state = await reads.getState({
        projectId: target.projectId,
        worktreeId: target.worktreeId,
      });
      const tab = state.tabsFile.tabs.find(
        (candidate) => candidate.id === target.chatId,
      );
      if (!tab || tab.readOnly || (tab.kind ?? 'chat') !== 'chat') return null;
      const page = await reads.transcriptPage({
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
      });
      return {
        agentLabel: await agentLabel(target),
        messages: voiceContextMessages(page.messages),
      };
    },
    async recordTurn(target, turn) {
      const saved = await getChatStateService().commitVoiceTurn(target, turn);
      if (!saved) throw new VoiceChatUnavailableError();
    },
    async sendHandoff(target, message) {
      const port = getChatStateCommandPort();
      if (!port) throw new Error('Chat command dispatch is unavailable.');
      const envelope: ChatCommandEnvelope = {
        schemaVersion: 1,
        commandId: randomUUID(),
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        command: {
          type: 'chat.send_message',
          chatId: target.chatId,
          userMessageId: message.messageId,
          text: message.text,
          inputMode: 'voice',
        },
      };
      // As this computer's person, like the composer's own send: voice mode
      // runs only in this computer's windows (`voice-call:local` is never
      // tunneled to a paired device), and the target is a chat that
      // chatContext already found open and writable for this session.
      const result = await dispatchTrustedChatCommand(
        envelope,
        createChatCommandDispatchOptions(port, getActiveDesktopRuntime(), {
          principalId: 'local-desktop-user',
          clientInstanceId: 'voice-mode',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: ['core.chat.write'],
        }),
      );
      if (
        result.outcome !== 'applied' &&
        result.outcome !== 'already_applied'
      ) {
        // Core reports a refused send as failed to the person; the reason
        // stays here, for diagnosis (no message text).
        logMainProcessWarn('Voice mode handoff was not sent', {
          outcome: result.outcome,
          ...(result.reason ? { reason: result.reason } : {}),
        });
        throw new Error(result.reason ?? 'The chat refused the handoff.');
      }
    },
    handoffState: (target, messageId) =>
      readChatTurnStatus(reads, { ...target, userMessageId: messageId }),
    handoffReply: (target, messageId) =>
      readHandoffReply(reads, { ...target, userMessageId: messageId }),
    async runModel<T>(request: VoiceModelRequest<T>): Promise<T> {
      const choice = await resolveReplyModel('voice-mode');
      if (choice === null)
        throw new VoiceAgentUnavailableError(UNAVAILABLE_MESSAGE);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS);
      try {
        return await runReplyModel(choice, {
          // The chat's project decides the work owner: its organization's
          // model policy and billing apply, as for the chat's own turns.
          scope: {
            workspaceId: request.target.projectId,
            worktreeId: request.target.worktreeId,
            chatId: request.target.chatId,
          },
          label: request.label,
          systemPrompt: request.systemPrompt,
          userMessage: request.userMessage,
          schema: jsonSchema(request.schema),
          isResult: request.isResult,
          signal: controller.signal,
        });
      } catch (error) {
        if (error instanceof VoiceReplyModelUnavailableError)
          throw new VoiceAgentUnavailableError(error.message);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    async handoffAsksFirst() {
      return (await readPreferencesFile()).voiceHandoffAsksFirst === true;
    },
    newId: () => randomUUID(),
    now: () => Date.now(),
  };
}

function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return true;
  if (Array.isArray(value)) return value.every(isJsonValue);
  return (
    typeof value === 'object' &&
    Object.values(value).every((entry) => isJsonValue(entry))
  );
}

/** Core's response schema as the helper runners take it. */
function jsonSchema(
  schema: Record<string, unknown>,
): Record<string, JsonValue> {
  const result: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!isJsonValue(value))
      throw new Error('The voice agent schema is not JSON.');
    result[key] = value;
  }
  return result;
}
