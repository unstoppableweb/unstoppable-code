import type { JSX } from 'react';
import {
  localPlatform,
  needsPageTitlebarDragRegion,
} from '@/lib/local-platform';
import { Button } from '@canopy/ui-shared/components';
import { CHAT_UNIT_LABEL, CHAT_UNIT_LABEL_PLURAL } from '@canopy/protocol';
import { PlusIcon as AppCatalogPlusIcon } from '@canopy/ui-shared/icons/AppIcons';
import { EmptyState } from '@canopy/ui-shared/components';

interface StandaloneColdStartEmptyStateProps {
  onNewChat: () => void;
}

export function StandaloneColdStartEmptyState({
  onNewChat,
}: StandaloneColdStartEmptyStateProps): JSX.Element {
  return (
    <div
      data-testid="cowork-empty-state"
      className="relative flex h-full flex-1 flex-col"
    >
      {needsPageTitlebarDragRegion(localPlatform()) && (
        <div className="electron-drag absolute inset-x-0 top-0 h-10" />
      )}
      <div className="flex flex-1 flex-col items-center justify-center p-8">
        <EmptyState
          inset="none"
          title={`No ${CHAT_UNIT_LABEL_PLURAL.toLowerCase()} yet`}
          subtitle={`Start a new ${CHAT_UNIT_LABEL.toLowerCase()} to get started.`}
          action={
            <Button
              variant="primary"
              onClick={onNewChat}
              data-testid="empty-new-chat"
            >
              <AppCatalogPlusIcon size="sm" aria-hidden="true" />
              New {CHAT_UNIT_LABEL}
            </Button>
          }
        />
      </div>
    </div>
  );
}
