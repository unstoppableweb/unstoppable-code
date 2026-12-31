'use client';

import { memo, useState, type JSX } from 'react';
import type {
  ClaudeModPluginDetailsTarget,
  ClaudeModsChatContext,
} from '@canopy/protocol/claude-mods';
import type { ClaudeModsSkippedMod } from '@canopy/ui-shared/components';
import { ClaudeModsSkippedNoticeView } from './ClaudeModsSkippedNotice';

const dismissedModsByChat = new Map<string, ReadonlySet<string>>();

export interface ClaudeModsComposerNoticeProps {
  readonly context: ClaudeModsChatContext;
  readonly mods: readonly ClaudeModsSkippedMod[];
  readonly onOpenDetails?: (details: ClaudeModPluginDetailsTarget) => void;
}

function ClaudeModsComposerNoticeComponent({
  context,
  mods,
  onOpenDetails,
}: ClaudeModsComposerNoticeProps): JSX.Element | null {
  const [dismissed, setDismissed] = useState(() =>
    dismissedModsByChat.get(context.chatId),
  );
  if (
    mods.length === 0 ||
    (dismissed !== undefined &&
      mods.every((mod) => dismissed.has(mod.pluginId)))
  ) {
    return null;
  }
  return (
    <ClaudeModsSkippedNoticeView
      mods={mods}
      context={context}
      {...(onOpenDetails !== undefined ? { onOpenDetails } : {})}
      placement="composer"
      onDismiss={(): void => {
        const named = new Set(mods.map((mod) => mod.pluginId));
        dismissedModsByChat.set(context.chatId, named);
        setDismissed(named);
      }}
    />
  );
}

export const ClaudeModsComposerNotice = memo(ClaudeModsComposerNoticeComponent);
