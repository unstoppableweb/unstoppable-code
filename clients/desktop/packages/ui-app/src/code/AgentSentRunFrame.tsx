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

/** A web transcript message as agent-sent runs read it, with its text. */
export interface ChatAgentSentRunMessage extends AgentSentRunMessage {
  readonly text: string;
}

/**
 * A web transcript message as agent-sent runs read it (`agentSentRuns`).
 * Web projects no question answers: an in-turn answer is a person's steering
 * bubble, so it is a row like any other.
 */
export function chatAgentSentRunMessage(
  message: RemoteControlChatMessage,
): ChatAgentSentRunMessage {
  return {
    id: message.messageId,
    role: message.role,
    ...(message.agentSent ? { agentSent: message.agentSent } : {}),
    // Cached history carries the watcher only in its parts.
    watcherFired: readChatWatcherFired(message),
    blocks: hasSteeringChatPart(message.parts) ? IN_TURN_STEERING : NO_BLOCKS,
    text: message.text,
  };
}

/**
 * A web container's drawn rows for `AgentSentRunsProvider`: each user
 * message as runs read it, anything else `null`. The rows keep their
 * identity while every row keeps its message, so a reply streaming into a
 * turn (a `null` row) never rebuilds the turn's runs.
 */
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

/** The text a web run reads aloud for one of its messages. */
export function chatAgentSentRunText(message: ChatAgentSentRunMessage): string {
  return message.text;
}

export interface AgentSentRunFrameProps {
  /** The message, as `agentSentRuns` read it. */
  readonly message: AgentSentRunMessage;
  readonly agentSent: AgentSentInfo;
  readonly receivingContext: AgentSentReceivingContext;
  /** When the message was sent, in epoch milliseconds. */
  readonly timestamp: number;
  /** Whether the message steers a running turn. */
  readonly steering: boolean;
  /** The message's own text, as its bubble copies it; read when alone. */
  readonly text: string;
  /** The chat a paid read aloud voice bills; without one it bills personal. */
  readonly readAloudChat?: VoiceChatTarget;
  /**
   * Draws the host's bubble with the title row the run decides: `undefined`
   * when the bubble has no title.
   */
  readonly bubble: (header: ReactNode) => ReactNode;
}

/**
 * The one place an agent-sent message's run decides where things go (CAN-9126).
 * Back-to-back messages from one sender form a run, built by the container
 * from the rows it draws now (`AgentSentRunsProvider`): the "Message from"
 * line sits above its first message and one footer, the time and Read aloud
 * where the host reports voice features, under its last. A message alone is
 * a run of one. An unverified app's later bubbles repeat its warning in
 * their title row. Desktop and both web transcripts mount it.
 */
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
  // Agent-sent text is always read as parts, so its size limit applies to a
  // lone message too; a run reads each message's own text, each sanitized
  // and parsed on its own when playback starts.
  const readAloudText = useMemo(() => run?.texts ?? [text], [run, text]);
  const readAloudMemberKeys = useMemo(
    () => run?.messageIds.map(agentSentReadKey),
    [run],
  );
  // The sender shows on the line above, so the bubble's title row only
  // carries the steering state and an unverified run's repeated warning.
  const header =
    unverifiedContinuation || steering ? (
      <>
        {unverifiedContinuation ? <AgentSentUnverifiedLabel compact /> : null}
        {steering ? <SteeringTitle /> : null}
      </>
    ) : undefined;
  // The rows share one box so they move as one object: on the phone tier
  // the box right-aligns them together with the bubble's own fit-content
  // wrapper. Its 8px gap is the turn column's, which the footer relies on.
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
            // Playback keeps the key of the message whose footer started it;
            // a later footer of a run that holds that message shows and
            // stops it. A watcher message keeps its old look.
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
