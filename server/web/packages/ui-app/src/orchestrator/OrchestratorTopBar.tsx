'use client';

import type { JSX, ReactNode } from 'react';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { MobileTopBarButton, Surface } from '@canopy/ui-shared/components';
import { AppAdvisorIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { OrchestratorGlyph } from './OrchestratorGlyph';
import { useOrchestratorName } from './OrchestratorName';

export interface OrchestratorTopBarIdentity {
  readonly name: string;
  readonly glyph: ReactNode;
}

export interface OrchestratorTopBarProps {
  readonly actions?: ReactNode;
  readonly mobile?: boolean;
  readonly onClose?: () => void;
  readonly testIdPrefix: string;
  readonly identity?: OrchestratorTopBarIdentity;
  readonly titleAccessory?: ReactNode;
}

export function OrchestratorTopBar({
  actions,
  mobile = false,
  onClose,
  testIdPrefix: prefix,
  identity,
  titleAccessory,
}: OrchestratorTopBarProps): JSX.Element {
  const icon = identity?.glyph ?? (
    <OrchestratorGlyph
      size="xs"
      fallback={<AppAdvisorIcon size="sm" className="shrink-0 fg-secondary" />}
    />
  );
  const orchestratorName = useOrchestratorName();
  const title = identity?.name ?? orchestratorName;
  const titleMask =
    identity === undefined && orchestratorName === ORCHESTRATOR_LABEL
      ? ''
      : ` ${REPLAY_MASK_CLASS}`;
  return (
    <div
      className={mobile ? 'flex h-12 shrink-0' : 'flex h-10.75 shrink-0'}
      data-testid={mobile ? undefined : `${prefix}-titlebar`}
    >
      <Surface
        variant="section"
        boundary="bottom"
        padding={mobile ? 'toolbar-tight' : 'toolbar-compact'}
        gap="inline"
        direction="row"
        className="min-w-0 flex-1 items-center"
      >
        {icon}
        <span
          className={`min-w-0 flex-1 truncate text-s font-medium fg-primary/80${titleMask}`}
        >
          {title}
        </span>
        {titleAccessory}
        {mobile && (
          <span className={`contents${titleMask}`}>
            <MobileTopBarButton
              onClick={onClose}
              aria-label={`Close ${title}`}
              data-testid={`${prefix}-close`}
            >
              <span aria-hidden="true">✕</span>
            </MobileTopBarButton>
          </span>
        )}
        {actions}
      </Surface>
    </div>
  );
}
