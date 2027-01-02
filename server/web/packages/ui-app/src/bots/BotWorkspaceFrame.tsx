'use client';

import type { JSX, ReactNode } from 'react';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { BotGlyph, Button, Tooltip } from '@canopy/ui-shared/components';
import { SettingsIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { OrchestratorOverlay } from '../orchestrator/OrchestratorOverlay';
import { OrchestratorTopBar } from '../orchestrator/OrchestratorTopBar';

export interface BotWorkspaceFrameProps {
  readonly bot: BotRecord;
  readonly mobile?: boolean;
  readonly onClose: () => void;
  readonly onOpenSettings?: () => void;
  readonly testIdPrefix: string;
  readonly children: ReactNode;
  readonly activityAction?: ReactNode;
  readonly aside?: ReactNode;
}

export function BotWorkspaceFrame({
  bot,
  mobile = false,
  onClose,
  onOpenSettings,
  testIdPrefix,
  children,
  activityAction,
  aside,
}: BotWorkspaceFrameProps): JSX.Element {
  return (
    <OrchestratorOverlay
      extent="overlay"
      testId={`${testIdPrefix}-overlay`}
      titlebar={
        <OrchestratorTopBar
          testIdPrefix={testIdPrefix}
          mobile={mobile}
          onClose={onClose}
          actions={
            activityAction ??
            (onOpenSettings === undefined ? undefined : (
              <span className={`contents ${REPLAY_MASK_CLASS}`}>
                <Tooltip label="Settings">
                  <Button
                    variant="ghost"
                    size="compact"
                    iconOnly
                    onClick={onOpenSettings}
                    aria-label={`${bot.name} settings`}
                    data-testid={`${testIdPrefix}-settings`}
                  >
                    <SettingsIcon size={16} aria-hidden="true" />
                  </Button>
                </Tooltip>
              </span>
            ))
          }
          identity={{
            name: bot.name,
            glyph: <BotGlyph value={bot.glyph} botId={bot.botId} size="xs" />,
          }}
        />
      }
    >
      {aside === undefined || aside === null ? (
        children
      ) : (
        <div className="@container flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col @3xl:flex-row">
            {children}
            {aside}
          </div>
        </div>
      )}
    </OrchestratorOverlay>
  );
}
