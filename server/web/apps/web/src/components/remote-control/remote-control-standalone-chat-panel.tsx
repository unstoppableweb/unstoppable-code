'use client';
import {
  ChatComposerShell,
  DialogActionFooter,
} from '@canopy/ui-shared/components';
import { Stack } from '@canopy/ui-shared/components';
import type { AgentExecutionHarness } from '@canopy/protocol/models';

import { CHAT_LABEL } from '@canopy/protocol';
import type { RunningTurnSteerIntent } from '@canopy/app-state';
import type {
  RemoteControlAgentModelConfig,
  RemoteControlChatThinkingLevel,
  RemoteControlChatCloudAttachmentRef,
} from '@canopy/protocol/remote-control/shell';
import type { SerializedFileReference } from '@canopy/ui-rich/types';
import { remoteFileReferencesForMessage } from '@/lib/remote-control/remote-file-references';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  RemoteControlCommandButton,
  RemoteControlPanelEmptyHint,
  RemoteControlPanelShell,
} from './remote-control-panel-shell';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import {
  type RemoteControlChatMessageView,
  type RemoteControlSessionShellState,
} from './remote-control-types';
import {
  ChatMessageRow,
  chatMessageKey,
  foldToolResultsIntoToolUses,
  hasInFlightTurn,
} from './remote-control-chat-selectors';
import { orderRemoteControlChatMessagesForDisplay } from './remote-control-chat-optimistic';
import { Surface } from '@canopy/ui-shared/components';

const EMPTY_MESSAGE = 'No messages synced yet.';
const SYNCING_MESSAGE = 'Syncing chat…';

export function selectStandaloneChatMessages(
  messages: ReadonlyArray<RemoteControlChatMessageView>,
  standaloneChatId: string | undefined,
): RemoteControlChatMessageView[] {
  if (!standaloneChatId) return [];
  return foldToolResultsIntoToolUses(
    orderRemoteControlChatMessagesForDisplay(
      messages.filter(
        (m) => m.scope === 'standalone' && m.localChatId === standaloneChatId,
      ),
    ),
  );
}

/**
 * Resolve the per-chat `projectLocalId` for the standalone chat with the
 * given local id. When the chat row has not hydrated yet we leave the field
 * unset so local Canopy can resolve by chat id instead of routing to a guessed
 * standalone project.
 */
export function resolveStandaloneProjectLocalId(
  state: Pick<RemoteControlSessionShellState, 'standaloneChats'>,
  standaloneChatLocalId: string | undefined,
): string | undefined {
  if (!standaloneChatLocalId) return undefined;
  const cached = state.standaloneChats.find(
    (c) => c.localId === standaloneChatLocalId,
  );
  return cached?.projectLocalId;
}

/**
 * Optional per-turn composer settings the standalone thinking/fast chips carry
 * on send (CAN-1217). Both are additive: an untouched chip omits its field so
 * the desktop chat's default is preserved.
 */
export interface StandaloneChatSendOptions {
  thinkingLevel?: RemoteControlChatThinkingLevel;
  fastMode?: boolean;
  userMessageId?: string;
  cloudAttachments?: RemoteControlChatCloudAttachmentRef[];
  fileReferences?: SerializedFileReference[];
  /** Steer the turn it names instead of queueing (CAN-10289). */
  steerIntent?: RunningTurnSteerIntent;
}

export function buildStandaloneChatSendRequest(
  state: RemoteControlSessionShellState,
  chatId: string | undefined,
  message: string,
  options: StandaloneChatSendOptions = {},
): Parameters<NonNullable<RemoteControlPanelProps['onSendCommand']>>[0] | null {
  if (!chatId) return null;
  const projectLocalId = resolveStandaloneProjectLocalId(state, chatId);
  const modelConfig: RemoteControlAgentModelConfig = {};
  if (options.thinkingLevel !== undefined) {
    modelConfig.thinkingLevel = options.thinkingLevel;
  }
  if (options.fastMode !== undefined) {
    modelConfig.fastMode = options.fastMode;
  }
  const hasModelConfig = Object.keys(modelConfig).length > 0;
  return {
    type: 'portal.standalone_chat.send',
    target: { standaloneChatLocalId: chatId },
    payload: {
      ...(projectLocalId ? { projectLocalId } : {}),
      chatId,
      message,
      ...(options.userMessageId
        ? { userMessageId: options.userMessageId }
        : {}),
      ...(options.cloudAttachments?.length
        ? { cloudAttachments: options.cloudAttachments }
        : {}),
      ...(options.fileReferences?.length
        ? {
            fileReferences: remoteFileReferencesForMessage(
              options.fileReferences,
            ),
          }
        : {}),
      ...(options.thinkingLevel !== undefined
        ? { thinkingLevel: options.thinkingLevel }
        : {}),
      ...(hasModelConfig ? { modelConfig } : {}),
      ...(options.steerIntent === undefined
        ? {}
        : {
            sendWhileRunning: options.steerIntent.sendWhileRunning,
            steerTurnId: options.steerIntent.steerTurnId,
          }),
    },
  };
}

export function buildStandaloneChatCancelRequest(
  state: RemoteControlSessionShellState,
  chatId: string | undefined,
): Parameters<NonNullable<RemoteControlPanelProps['onSendCommand']>>[0] | null {
  if (!chatId) return null;
  const projectLocalId = resolveStandaloneProjectLocalId(state, chatId);
  return {
    type: 'portal.standalone_chat.cancel',
    target: { standaloneChatLocalId: chatId },
    payload: {
      ...(projectLocalId ? { projectLocalId } : {}),
      chatId,
    },
  };
}

/**
 * Build the `portal.standalone_chat.set_model` command (CAN-1219). Persists the
 * model on the standalone/cowork chat tab WITHOUT sending a message so the
 * standalone model picker mirrors desktop cowork's persistent picker.
 */
export function buildStandaloneChatSetModelRequest(
  state: RemoteControlSessionShellState,
  chatId: string | undefined,
  model: string,
  executionHarness?: AgentExecutionHarness,
): Parameters<NonNullable<RemoteControlPanelProps['onSendCommand']>>[0] | null {
  if (!chatId) return null;
  const projectLocalId = resolveStandaloneProjectLocalId(state, chatId);
  return {
    type: 'portal.standalone_chat.set_model',
    target: { standaloneChatLocalId: chatId },
    payload: {
      ...(projectLocalId ? { projectLocalId } : {}),
      chatId,
      model,
      ...(executionHarness === undefined ? {} : { executionHarness }),
    },
  };
}

export function RemoteControlStandaloneChatPanel({
  state,
  target,
  standaloneChatId,
  commandsDisabled = false,
  visibleStatus = 'inactive',
  hydrating = false,
  onSendCommand,
}: RemoteControlPanelProps) {
  const targetChatId =
    standaloneChatId ??
    (target?.kind === 'standalone-chat' ? target.standaloneChatId : undefined);
  // Frontend plan §3 (standalone): track the canonical chat id locally so a
  // successful command response carrying `chatId` updates the panel without
  // waiting for the projection delta. Fall back to the target id when no
  // override has been installed.
  const [overrideChat, setOverrideChat] = useState<{
    baseChatId: string | undefined;
    chatId: string;
  } | null>(null);
  const scopedOverrideChatId =
    overrideChat && overrideChat.baseChatId === targetChatId
      ? overrideChat.chatId
      : null;
  const resolvedChatId = scopedOverrideChatId ?? targetChatId;
  // The standalone chat panel uses the dedicated command family and includes
  // the owning projectLocalId when the cached chat row is available. Local
  // Canopy still accepts old payloads without it, but sending the scoped id
  // avoids routing colliding chat ids through the default standalone project.
  const messages = useMemo(
    () => selectStandaloneChatMessages(state.chatMessages, resolvedChatId),
    [state.chatMessages, resolvedChatId],
  );
  const turnInFlight = hasInFlightTurn(messages);

  const [composerText, setComposerText] = useState('');
  const transcriptRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const node = transcriptRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [messages.length]);

  const sendDisabled = commandsDisabled || composerText.trim().length === 0;

  return (
    <RemoteControlPanelShell
      title={`Standalone ${CHAT_LABEL}`}
      description={
        resolvedChatId
          ? `Chat ${resolvedChatId}`
          : 'Select a standalone chat from the sidebar.'
      }
      visibleStatus={visibleStatus}
      commandsDisabled={commandsDisabled}
      testId="remote-control-panel-standalone-chat"
    >
      <div className="flex h-full flex-col gap-3">
        <div
          ref={transcriptRef}
          className="flex-1 overflow-auto"
          data-testid="remote-control-chat-transcript"
        >
          {messages.length === 0 ? (
            <Surface variant="subtle">
              <div className="px-4 py-3 text-s fg-secondary">
                <RemoteControlPanelEmptyHint
                  hydrating={hydrating}
                  syncingMessage={SYNCING_MESSAGE}
                  emptyMessage={EMPTY_MESSAGE}
                />
              </div>
            </Surface>
          ) : (
            <Stack as="ul" gap="item">
              {messages.map((message) => (
                <ChatMessageRow
                  key={chatMessageKey(message)}
                  message={message}
                />
              ))}
            </Stack>
          )}
        </div>
        <ChatComposerShell>
          <textarea
            value={composerText}
            onChange={(event) => setComposerText(event.target.value)}
            disabled={commandsDisabled}
            placeholder="Send a message"
            rows={3}
            className="w-full resize-none bg-transparent px-3 py-2 text-s fg-primary placeholder:fg-secondary outline-none"
            data-testid="remote-control-chat-composer"
          />
          <DialogActionFooter center padding="compact">
            {turnInFlight ? (
              <RemoteControlCommandButton
                label="Stop"
                variant="secondary"
                commandsDisabled={commandsDisabled}
                visibleStatus={visibleStatus}
                testId="remote-control-chat-stop"
                onClick={async () => {
                  if (!onSendCommand || !resolvedChatId) return;
                  const request = buildStandaloneChatCancelRequest(
                    state,
                    resolvedChatId,
                  );
                  if (!request) return;
                  return onSendCommand(request);
                }}
              />
            ) : null}
            <RemoteControlCommandButton
              label="Send"
              commandsDisabled={sendDisabled}
              visibleStatus={visibleStatus}
              testId="remote-control-chat-send"
              onClick={async () => {
                if (!onSendCommand || !resolvedChatId) return;
                const text = composerText.trim();
                if (!text) return;
                const request = buildStandaloneChatSendRequest(
                  state,
                  resolvedChatId,
                  text,
                );
                if (!request) return;
                const result = await onSendCommand(request);
                setComposerText('');
                // Frontend plan §3: pin the canonical chat id from the
                // adapter response so subsequent sends route to the same
                // thread even before the projection upserts.
                if (result.chatId && result.chatId !== resolvedChatId) {
                  setOverrideChat({
                    baseChatId: targetChatId,
                    chatId: result.chatId,
                  });
                }
                return result;
              }}
            />
          </DialogActionFooter>
        </ChatComposerShell>
      </div>
    </RemoteControlPanelShell>
  );
}
