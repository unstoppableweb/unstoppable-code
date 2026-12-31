import { memo, type JSX } from 'react';
import type { ToolMessageSender } from '@canopy/protocol/remote-control/shell';
import { McpIcon } from '../../icons';
import { REPLAY_MASK_CLASS } from '../../lib/replay-privacy';
import { SubagentIcon } from '../../icons/SubagentIcon';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';

interface AgentSentMarkerProps {
  agentSent: ToolMessageSender;
  layout?: 'block' | 'inline';
}

export const AgentSentMarker = memo(function AgentSentMarker({
  agentSent,
  layout = 'block',
}: AgentSentMarkerProps): JSX.Element {
  const inline = layout === 'inline';
  const rowClass = inline
    ? `flex min-w-0 max-w-full items-center gap-1.5 ${CHAT_META_TEXT_CLASS}`
    : `pb-1 flex min-w-0 max-w-full items-center gap-1.5 ${CHAT_META_TEXT_CLASS}`;
  const iconSize = inline ? 14 : 11;
  if (agentSent.kind === 'managed_delegate') {
    return (
      <span
        data-testid="agent-sent-marker"
        data-sender="managed_delegate"
        className={rowClass}
      >
        <SubagentIcon size={iconSize} className="shrink-0" />
        <span data-testid="agent-sent-marker-name" className="min-w-0 truncate">
          Sent by <span className={REPLAY_MASK_CLASS}>{agentSent.title}</span>
        </span>
      </span>
    );
  }
  return (
    <span
      data-testid="agent-sent-marker"
      data-verified={agentSent.verified ? 'true' : 'false'}
      className={rowClass}
    >
      <McpIcon aria-hidden="true" size="sm" className="shrink-0" />
      <span
        data-testid="agent-sent-marker-name"
        className="min-w-0 truncate"
        title={agentSent.clientName}
      >
        Sent by {agentSent.clientName}
      </span>
      {agentSent.verified ? null : <AgentSentUnverifiedLabel />}
    </span>
  );
});

export function AgentSentUnverifiedLabel({
  compact = false,
}: {
  compact?: boolean;
}): JSX.Element {
  const label = (
    <span
      data-testid="agent-sent-marker-unverified"
      className="shrink-0 fg-warning"
    >
      Unverified app
    </span>
  );
  return compact ? (
    <span
      data-testid="agent-sent-continuation-unverified"
      className={`pb-1 flex min-w-0 items-center ${CHAT_META_TEXT_CLASS}`}
    >
      {label}
    </span>
  ) : (
    label
  );
}
