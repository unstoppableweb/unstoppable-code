'use client';

import { useState, type JSX } from 'react';
import type { BotsSnapshot } from '@canopy/app-core';
import {
  botsPinnedToProject,
  type BotsSidebarActions,
} from '@canopy/app-state/bots';
import { SidebarMoreRow } from '@canopy/ui-shared/components';
import {
  BotSidebarRow,
  type BotOpenOrigin,
  type BotRowStatus,
} from './BotsSidebarSection';
import { BOTS_COPY } from './bots-copy';

/** Pinned Bot rows shown before More collapses the rest. */
export const BOTS_PINNED_ROWS_CAP = 2;

export interface BotsPinnedRowsProps {
  readonly snapshot: BotsSnapshot;
  readonly projectId: string;
  readonly selectedBotId: string | null;
  readonly onOpenBot: (botId: string, origin?: BotOpenOrigin) => void;
  /** Opens a Bot's settings; a row the person can edit lists Settings first in its menu. */
  readonly onOpenBotSettings?: (botId: string) => void;
  readonly statusFor?: (botId: string) => BotRowStatus | undefined;
  /** Placement writes; each row's menu then offers Unpin from this project. */
  readonly actions?: BotsSidebarActions;
  readonly touch?: boolean;
}

/**
 * The Bots pinned to one project, directly under its header and before its
 * first worktree or Work Entry (BOTS-08): the shared Work Entry row with the
 * Bot glyph, two rows and the rest behind the shared More / Less row. Pinned
 * rows are not items: they never join item groups or Activity mode
 * (decision D9). Renders nothing for a project with no pinned Bots.
 */
export function BotsPinnedRows({
  snapshot,
  projectId,
  selectedBotId,
  onOpenBot,
  onOpenBotSettings,
  statusFor,
  actions,
  touch = false,
}: BotsPinnedRowsProps): JSX.Element | null {
  const [expanded, setExpanded] = useState(false);
  const bots = botsPinnedToProject(snapshot, projectId);
  if (bots.length === 0) return null;
  const capped = bots.length > BOTS_PINNED_ROWS_CAP;
  const shown =
    expanded || !capped ? bots : bots.slice(0, BOTS_PINNED_ROWS_CAP);
  const hidden = bots.length - BOTS_PINNED_ROWS_CAP;
  return (
    <div
      className="mt-px flex flex-col gap-px"
      data-testid={`sidebar-project-${projectId}-bots`}
    >
      {shown.map((bot) => (
        <BotSidebarRow
          key={bot.botId}
          bot={bot}
          selected={selectedBotId === bot.botId}
          status={statusFor?.(bot.botId)}
          onOpenBot={onOpenBot}
          testIdPrefix={`sidebar-project-${projectId}-bot-`}
          touch={touch}
          actions={actions}
          pinnedProjectId={projectId}
          onOpenBotSettings={onOpenBotSettings}
        />
      ))}
      {capped && (
        <SidebarMoreRow
          expanded={expanded}
          onToggle={(): void => setExpanded((value) => !value)}
          count={hidden}
          ariaLabel={
            expanded
              ? BOTS_COPY.pinnedLessLabel
              : BOTS_COPY.pinnedMoreLabel(hidden)
          }
          testId={`sidebar-project-${projectId}-bots-more`}
          touchTarget={touch}
        />
      )}
    </div>
  );
}
