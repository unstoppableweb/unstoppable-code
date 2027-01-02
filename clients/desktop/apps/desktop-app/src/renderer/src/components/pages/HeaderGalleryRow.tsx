import type { JSX } from 'react';
import { Surface } from '@canopy/ui-shared/components';
import { WorktreeTopBar } from '@/components/panels/WorktreeTopBar';
import { HEADER_STATE_GALLERY_PROJECT_ID } from './headerStateGalleryData';

export function HeaderGalleryRow({
  worktreeId,
}: {
  worktreeId: string;
}): JSX.Element {
  return (
    <div data-testid={`header-state-row-${worktreeId}`}>
      <Surface variant="outline" className="overflow-hidden">
        <WorktreeTopBar
          projectId={HEADER_STATE_GALLERY_PROJECT_ID}
          worktreeId={worktreeId}
          viewModeReady
        />
      </Surface>
    </div>
  );
}
