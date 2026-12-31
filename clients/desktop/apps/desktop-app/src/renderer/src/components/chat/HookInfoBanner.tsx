import { memo, useContext, type JSX } from 'react';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isActivitySectionVisibleForWorkspaceType } from '@canopy/app-state';
import { getHookTriggerDisplayName } from '@canopy/desktop-shared/hooks';
import type { ActivitySectionId } from '@canopy/desktop-shared/types';
import { openActivityCardBesideChat } from '@/lib/panels/open-activity-card';
import { panelSurfaceForWorktreeKey } from '@/lib/panels/panel-surface';
import { useWorkspaceAccess } from '@/lib/workspace-access';
import { ChatMarkdownFileTargetContext } from './chat-markdown-file-target';
import { Button, ChatHookStartedBanner } from '@canopy/ui-shared/components';

const HOOKS_SECTION = {
  id: 'hooks',
  title: 'Hooks',
} as const satisfies { id: ActivitySectionId; title: string };

export const HookInfoBanner = memo(function HookInfoBanner({
  triggerName,
  timestamp,
  originChatTabId,
}: {
  triggerName: string;
  timestamp: number;
  originChatTabId: string | undefined;
}): JSX.Element {
  const target = useContext(ChatMarkdownFileTargetContext);
  const access = useWorkspaceAccess();
  const hookName = getHookTriggerDisplayName(triggerName);
  const worktreeKey =
    target === null || isPairedComputerId(target.projectId)
      ? null
      : `${target.projectId}/${target.worktreeId}`;
  const openHooks =
    worktreeKey !== null &&
    originChatTabId !== undefined &&
    isActivitySectionVisibleForWorkspaceType(
      HOOKS_SECTION.id,
      panelSurfaceForWorktreeKey(worktreeKey) === 'cowork'
        ? 'cowork'
        : 'single-repo',
    ) &&
    access.mode === 'read-write'
      ? (): void => {
          void openActivityCardBesideChat(
            worktreeKey,
            HOOKS_SECTION,
            originChatTabId,
          );
        }
      : null;

  return (
    <ChatHookStartedBanner
      hookName={hookName}
      timestamp={timestamp}
      {...(openHooks !== null
        ? {
            hookControl: (
              <Button
                variant="link"
                data-testid="chat-hook-info-open-hooks"
                onClick={openHooks}
              >
                {hookName}
              </Button>
            ),
          }
        : {})}
    />
  );
});
