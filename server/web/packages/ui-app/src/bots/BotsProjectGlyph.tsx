'use client';

import type { JSX, ReactNode } from 'react';
import type { BotsSnapshot } from '@canopy/app-core';
import { botsPinnedToProject } from '@canopy/app-state/bots';
import {
  BotGlyph,
  Tooltip,
  WORKSPACE_GLYPH_RADIUS_CLASS,
} from '@canopy/ui-shared/components';
import { BOTS_COPY } from './bots-copy';

export interface BotsProjectGlyphProps {
  readonly snapshot: BotsSnapshot;
  readonly projectId: string;
  /** The project's own icon, shown when no Bot is pinned to it. */
  readonly fallback: ReactNode;
}

/**
 * A project's leading icon (CAN-8938): the glyph of the first Bot pinned to
 * it, in place of the project icon, so the pin shows without a row of its
 * own. Hovering names the Bot (or every pinned Bot). It is not a link: the
 * row still opens and toggles the project. Projects with no pinned Bot keep
 * their own icon. The project's menu unpins each Bot.
 */
export function BotsProjectGlyph({
  snapshot,
  projectId,
  fallback,
}: BotsProjectGlyphProps): JSX.Element {
  const bots = botsPinnedToProject(snapshot, projectId);
  const first = bots[0];
  if (first === undefined) return <>{fallback}</>;
  return (
    // Bot names are the person's own text, and the bubble portals outside
    // the masked sidebar, so session replay blocks it (as Bot rows do).
    <Tooltip
      label={BOTS_COPY.pinnedBotsLabel(bots.map((bot) => bot.name))}
      placement="right"
      replayBlock
    >
      {/* The project icon's shape and size: its 16px tile and corner, and
          its inner glyph, the badge's 14px folder at its 0.75 scale (10.5px),
          in place of the Bot glyph's 12px (the `!` beats the icon's inline
          size). The Bot keeps its own colors. */}
      <span
        className={`inline-flex h-4 w-4 items-center justify-center overflow-hidden ${WORKSPACE_GLYPH_RADIUS_CLASS} [&_svg]:size-[calc(var(--spacing)*3.5*0.75)]!`}
        data-testid={`sidebar-project-${projectId}-bot-glyph`}
      >
        <BotGlyph value={first.glyph} size="xs" emojiTile={false} />
      </span>
    </Tooltip>
  );
}
