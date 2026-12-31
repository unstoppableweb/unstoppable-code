import type { JSX } from 'react';
import { Badge } from '../primitives/Badge';
import { StatusToneText, useItemStateMarks } from './ItemStateMark';
import {
  mcpConnectionStatusBadgeTone,
  mcpConnectionStatusLabel,
  type McpConnectionBadge,
} from '../lib/mcp-card-display';

export interface McpConnectionStatusBadgeProps {
  readonly badge: McpConnectionBadge;
  readonly dataTestId?: string;
  readonly providerTestId?: string;
}

export function McpConnectionStatusBadge({
  badge,
  dataTestId = 'mcp-server-status-badge',
  providerTestId = 'mcp-server-status-provider',
}: McpConnectionStatusBadgeProps): JSX.Element {
  const neutralText = useItemStateMarks();
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
      {neutralText ? (
        <StatusToneText
          tone={mcpConnectionStatusBadgeTone(badge.status)}
          size="xs"
          testId={dataTestId}
          status={badge.status}
        >
          {mcpConnectionStatusLabel(badge.status)}
        </StatusToneText>
      ) : (
        <Badge
          tone={mcpConnectionStatusBadgeTone(badge.status)}
          data-testid={dataTestId}
        >
          {mcpConnectionStatusLabel(badge.status)}
        </Badge>
      )}
      {badge.isProvider && (
        <span className="text-3xs fg-secondary" data-testid={providerTestId}>
          Agent provider
        </span>
      )}
    </span>
  );
}
