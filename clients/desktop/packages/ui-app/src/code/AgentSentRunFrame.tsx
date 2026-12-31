'use client';

import { useMemo, useState, type JSX, type ReactNode } from 'react';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import {
  readChatWatcherFired,
  type RemoteControlChatMessage,
} from '@canopy/protocol/remote-control/shell';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  AgentSentFromLine,
  SteeringTitle,
  agentSentReadAloudEligible,
  useAgentSentContinuation,
  useAgentSentContinued,
  useAgentSentRun,
  useAgentSentUnverifiedContinuation,
  type AgentSentReceivingContext,
  type AgentSentRunMessage,
} from '@canopy/ui-shared';
import {
  AgentSentStampLine,
  AgentSentUnverifiedLabel,
  useIsPhone,
} from '@canopy/ui-shared/components';
import { hasSteeringChatPart } from '@canopy/ui-shared/components/chat';
import { TurnReadAloudAction } from '../voice/TurnReadAloudAction';
import { agentSentReadKey } from '../voice/agent-sent-read-key';

const NO_BLOCKS: AgentSentRunMessage['blocks'] = [];
const IN_TURN_STEERING: AgentSentRunMessage['blocks'] = [
  { type: 'text', steering: { startsTurn: false } },
];

export interface ChatAgentSentRunMessage extends AgentSentRunMessage {
  readonly text: string;
}

export function chatAgentSentRunMessage(
  message: RemoteControlChatMessage,
): ChatAgentSentRunMessage {
  return {
    id: message.messageId,
    role: message.role,
    ...(message.agentSent ? { agentSent: message.agentSent } : {}),
    watcherFired: readChatWatcherFired(message),
    blocks: hasSteeringChatPart(message.parts) ? IN_TURN_STEERING : NO_BLOCKS,
    text: message.text,
  };
}

export function useChatAgentSentRunRows(
  messages: readonly (RemoteControlChatMessage | null)[],
): readonly (ChatAgentSentRunMessage | null)[] {
  const [memo, setMemo] = useState(() => ({
    messages,
    rows: chatAgentSentRunRows(messages),
  }));
  if (
    memo.messages.length === messages.length &&
    memo.messages.every((message, index) => message === messages[index])
  ) {
    return memo.rows;
  }
  const next = { messages, rows: chatAgentSentRunRows(messages) };
  setMemo(next);
  return next.rows;
}

function chatAgentSentRunRows(
  messages: readonly (RemoteControlChatMessage | null)[],
): (ChatAgentSentRunMessage | null)[] {
  return messages.map((message) =>
    message?.role === 'user' ? chatAgentSentRunMessage(message) : null,
  );
}

export function chatAgentSentRunText(message: ChatAgentSentRunMessage): string {
  return message.text;
}

export interface AgentSentRunFrameProps {
  readonly message: AgentSentRunMessage;
  readonly agentSent: AgentSentInfo;
  readonly receivingContext: AgentSentReceivingContext;
  readonly timestamp: number;
  readonly steering: boolean;
  readonly text: string;
  readonly readAloudChat?: VoiceChatTarget;
  readonly bubble: (header: ReactNode) => ReactNode;
}

export function AgentSentRunFrame({
  message,
  agentSent,
  receivingContext,
  timestamp,
  steering,
  text,
  readAloudChat,
  bubble,
}: AgentSentRunFrameProps): JSX.Element {
  const continuation = useAgentSentContinuation(message.id);
  const continued = useAgentSentContinued(message.id);
  const unverifiedContinuation = useAgentSentUnverifiedContinuation(message.id);
  const run = useAgentSentRun(message.id);
  const isPhone = useIsPhone();
  const readAloudText = useMemo(() => run?.texts ?? [text], [run, text]);
  const readAloudMemberKeys = useMemo(
    () => run?.messageIds.map(agentSentReadKey),
    [run],
  );
  const header =
    unverifiedContinuation || steering ? (
      <>
        {unverifiedContinuation ? <AgentSentUnverifiedLabel compact /> : null}
        {steering ? <SteeringTitle /> : null}
      </>
    ) : undefined;
  return (
    <div
      data-testid="agent-sent-message"
      className={`flex min-w-0 flex-col gap-2${isPhone ? ' items-end' : ''}`}
    >
      {continuation ? null : (
        <AgentSentFromLine
          agentSent={agentSent}
          receivingContext={receivingContext}
        />
      )}
      {bubble(header)}
      {continued ? null : (
        <AgentSentStampLine
          timestamp={timestamp}
          actions={
            agentSentReadAloudEligible(message) ? (
              <TurnReadAloudAction
                readKey={agentSentReadKey(message.id)}
                memberKeys={readAloudMemberKeys}
                text={readAloudText}
                chat={readAloudChat}
              />
            ) : undefined
          }
        />
      )}
    </div>
  );
}
