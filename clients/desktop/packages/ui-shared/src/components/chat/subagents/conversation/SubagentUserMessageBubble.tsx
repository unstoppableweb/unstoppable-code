import { REPLAY_BLOCK_CLASS } from '../../../../lib/replay-privacy';
import type { JSX, ReactNode } from 'react';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { TRANSCRIPT_PROSE_CLASS } from '../../../transcript-prose';
import { UserBubble } from '../../../UserBubble';
import { SteeringTitle } from '../../SteeringTitle';
import {
  AgentSentTitle,
  type AgentSentReceivingContext,
} from '../../AgentSentTitle';
import { useAgentSentReceivingContext } from '../../AgentSentReceivingContext';

export interface SubagentUserMessageBubbleProps {
  readonly children: ReactNode;
  readonly copyText: string;
  readonly steering?: boolean;
  readonly agentSent?: AgentSentInfo;
  readonly receivingContext?: AgentSentReceivingContext;
}

export function SubagentUserMessageBubble({
  children,
  copyText,
  steering = false,
  agentSent,
  receivingContext: explicitReceivingContext,
}: SubagentUserMessageBubbleProps): JSX.Element {
  const receivingContext = useAgentSentReceivingContext(
    explicitReceivingContext,
  );
  return (
    <div className="flex justify-end">
      <div className="max-w-full">
        <UserBubble
          copyText={copyText}
          header={
            agentSent || steering ? (
              <>
                {agentSent ? (
                  <AgentSentTitle
                    agentSent={agentSent}
                    receivingContext={receivingContext}
                  />
                ) : null}
                {steering ? <SteeringTitle /> : null}
              </>
            ) : undefined
          }
        >
          <div className={`${REPLAY_BLOCK_CLASS} ${TRANSCRIPT_PROSE_CLASS}`}>
            {children}
          </div>
        </UserBubble>
      </div>
    </div>
  );
}
