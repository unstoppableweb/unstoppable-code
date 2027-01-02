import type { JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
import { retryWebCoreModels } from '@/stores/chat/web-core';
import { useWebCoreModelCatalogStore } from '@/stores/chat/web-core/model-catalog';

export function WebCoreModelCatalogNotice({
  projectId,
}: {
  readonly projectId: string;
}): JSX.Element | null {
  const failed = useWebCoreModelCatalogStore(
    (state) => state.failed[projectId] === true,
  );
  if (!failed) return null;
  return (
    <Notice
      errorSource="cloud-model-catalog-load"
      intent="destructive"
      title="Couldn't load models"
      data-testid="chat-input-cloud-models-failed"
      actions={
        <NoticeButton
          variant="secondary"
          onClick={(): void => {
            void retryWebCoreModels(projectId);
          }}
          data-testid="chat-input-cloud-models-retry"
        >
          Try again
        </NoticeButton>
      }
    >
      This chat can't send until its models load.
    </Notice>
  );
}
