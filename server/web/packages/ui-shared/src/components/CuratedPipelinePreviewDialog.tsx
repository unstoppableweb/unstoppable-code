'use client';

import type { JSX, ReactNode } from 'react';
import {
  CuratedPipelineCatalog,
  type CuratedPipelineCatalogProps,
} from './CuratedPipelineCatalog';
import { DialogModal } from '../primitives/DialogModal';
import { SPACE_ROLE_GAP_CLASS, type SpaceRole } from '../primitives/Stack';

export interface CuratedPipelinePreviewDialogProps {
  catalog: CuratedPipelineCatalogProps;
  breadcrumbs?: ReactNode;
  breadcrumbsGap?: SpaceRole;
}

export function CuratedPipelinePreviewDialog({
  catalog,
  breadcrumbs,
  breadcrumbsGap,
}: CuratedPipelinePreviewDialogProps): JSX.Element | null {
  if (!catalog.selectedKey) return null;
  return (
    <DialogModal
      title="Preview workflow"
      onClose={catalog.onBack}
      maxWidth="3xl"
      dataTestId="curated-pipeline-preview-dialog"
      trapFocus
    >
      <div
        className={
          breadcrumbsGap === undefined
            ? ''
            : `flex flex-col ${SPACE_ROLE_GAP_CLASS[breadcrumbsGap]}`
        }
      >
        {breadcrumbs}
        <CuratedPipelineCatalog {...catalog} rows={[]} />
      </div>
    </DialogModal>
  );
}
