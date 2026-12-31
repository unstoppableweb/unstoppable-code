'use client';

import { lazy, memo, Suspense, type JSX } from 'react';
import type {
  ClaudeModPluginDetailsTarget,
  ClaudeModsChatContext,
} from '@canopy/protocol/claude-mods';

const LazyClaudeModsSkippedPart = lazy(async () => {
  const module = await import('./ClaudeModsSkippedNotice');
  return { default: module.ClaudeModsSkippedPart };
});

export interface DeferredClaudeModsSkippedPartProps {
  readonly data: unknown;
  readonly context?: ClaudeModsChatContext;
  readonly onOpenDetails?: (details: ClaudeModPluginDetailsTarget) => void;
}

function DeferredClaudeModsSkippedPartComponent({
  data,
  context,
  onOpenDetails,
}: DeferredClaudeModsSkippedPartProps): JSX.Element {
  return (
    <Suspense fallback={null}>
      <LazyClaudeModsSkippedPart
        data={data}
        {...(context !== undefined ? { context } : {})}
        {...(onOpenDetails !== undefined ? { onOpenDetails } : {})}
      />
    </Suspense>
  );
}

export const DeferredClaudeModsSkippedPart = memo(
  DeferredClaudeModsSkippedPartComponent,
);
