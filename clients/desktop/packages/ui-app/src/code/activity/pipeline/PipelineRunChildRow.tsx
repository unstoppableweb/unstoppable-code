'use client';

import type { JSX, ReactNode } from 'react';
import { Tooltip } from '@canopy/ui-shared';
import { MaximizeIcon as AppCatalogMaximizeIcon } from '@canopy/ui-shared/icons/AppIcons';
import { Button, Disclosure } from '@canopy/ui-shared/components';

export interface PipelineRunChildRowProps {
  readonly stepId: string;
  readonly label: string;
  readonly status?: ReactNode;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly children: ReactNode;
  readonly onOpen?: () => void;
}

export function PipelineRunChildRow({
  stepId,
  label,
  status,
  expanded,
  onToggle,
  children,
  onOpen,
}: PipelineRunChildRowProps): JSX.Element {
  return (
    <div className="relative">
      <Disclosure
        open={expanded}
        onOpenChange={onToggle}
        label={label}
        {...(status !== undefined && { hint: status })}
        dataTestId={`pipeline-step-child-${stepId}`}
      >
        {children}
      </Disclosure>
      {onOpen !== undefined && (
        <div className="absolute -top-1 right-0">
          <Tooltip label="Open in full view">
            <Button
              variant="ghost"
              size="compact"
              iconOnly
              onClick={onOpen}
              aria-label={`Open ${label} in full view`}
              data-testid={`pipeline-step-drill-${stepId}`}
            >
              <AppCatalogMaximizeIcon size="sm" aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>
      )}
    </div>
  );
}
