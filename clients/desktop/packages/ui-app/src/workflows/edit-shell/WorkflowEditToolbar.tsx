'use client';

import type { JSX, Ref } from 'react';
import { CustomizeBreadcrumbs } from '@canopy/ui-shared/components';

export interface WorkflowEditToolbarProps {
  readonly backLabel: string;
  readonly onLeave: () => void;
  readonly title: string;
  readonly privateTitle?: boolean;
  readonly actionsRef: Ref<HTMLDivElement>;
}

export function WorkflowEditToolbar({
  backLabel,
  onLeave,
  title,
  privateTitle = false,
  actionsRef,
}: WorkflowEditToolbarProps): JSX.Element {
  return (
    <div
      className="electron-drag flex min-h-11.5 shrink-0 items-center justify-between gap-3 px-3 py-2"
      data-testid="workflow-edit-toolbar"
    >
      <div className="electron-no-drag flex min-w-0">
        <CustomizeBreadcrumbs
          testId="workflow-edit-breadcrumb"
          items={[
            {
              key: 'back',
              label: backLabel,
              onSelect: onLeave,
              testId: 'workflow-edit-toolbar-back',
            },
            {
              key: 'current',
              label: title,
              title,
              privateLabel: privateTitle,
              shrink: true,
              testId: 'workflow-edit-toolbar-title',
            },
          ]}
        />
      </div>
      <div
        ref={actionsRef}
        className="electron-no-drag flex shrink-0 items-center"
        data-testid="workflow-edit-toolbar-actions"
      />
    </div>
  );
}
