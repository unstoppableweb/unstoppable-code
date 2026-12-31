import { memo, type JSX } from 'react';
import { subordinateSteeringRequest } from '@canopy/agent-transcript';
import type {
  AgentSentInfo,
  ChatWatcherFiredInfo,
  ToolMessageSender,
} from '@canopy/protocol/remote-control/shell';
import { REPLAY_MASK_CLASS } from '../../lib/replay-privacy';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';
import { AgentSentMarker } from './AgentSentMarker';
import { SubagentIcon } from '../../icons/SubagentIcon';
import {
  watcherFiredPresentation,
  type WatcherFiredPresentation,
} from './WatcherFiredTitle';
import {
  SUBAGENT_STEERING_REQUEST_LABEL,
  subagentSteeringRequestFromLabel,
} from './subagents/subagent-copy';

interface SteeringRequestTitleProps {
  requestedBy?: string;
  layout?: 'block' | 'inline';
}

export const SteeringRequestTitle = memo(function SteeringRequestTitle({
  requestedBy,
  layout = 'block',
}: SteeringRequestTitleProps): JSX.Element {
  const inline = layout === 'inline';
  return (
    <span
      data-testid="steering-request-title"
      className={
        inline
          ? `flex min-w-0 items-center gap-1.5 ${CHAT_META_TEXT_CLASS}`
          : `pb-1 flex items-center gap-1.5 ${CHAT_META_TEXT_CLASS}`
      }
    >
      <SubagentIcon size={inline ? 14 : 11} className="shrink-0" />
      <span
        className={inline ? `truncate ${REPLAY_MASK_CLASS}` : REPLAY_MASK_CLASS}
      >
        {requestedBy
          ? subagentSteeringRequestFromLabel(requestedBy)
          : SUBAGENT_STEERING_REQUEST_LABEL}
      </span>
    </span>
  );
});

export interface SteeringRequestPresentation {
  readonly text: string;
  readonly title: JSX.Element;
  readonly variant: 'info';
}

export function steeringRequestPresentation(
  text: string,
  agentSent?: ToolMessageSender,
  layout: 'block' | 'inline' = 'block',
): SteeringRequestPresentation | undefined {
  if (agentSent?.kind === 'external_agent') return undefined;
  const request = subordinateSteeringRequest(text);
  if (!request) return undefined;
  return {
    text: request.text,
    title: agentSent ? (
      <AgentSentMarker agentSent={agentSent} layout={layout} />
    ) : (
      <SteeringRequestTitle requestedBy={request.requestedBy} layout={layout} />
    ),
    variant: 'info',
  };
}

export function hostMessagePresentation(
  text: string,
  agentSent?: AgentSentInfo,
  layout: 'block' | 'inline' = 'block',
  watcherFired?: ChatWatcherFiredInfo,
): SteeringRequestPresentation | WatcherFiredPresentation | undefined {
  if (agentSent)
    return 'kind' in agentSent
      ? steeringRequestPresentation(text, agentSent, layout)
      : undefined;
  return (
    steeringRequestPresentation(text, undefined, layout) ??
    watcherFiredPresentation(text, layout, watcherFired)
  );
}
