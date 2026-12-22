'use client';

import type { JSX, ReactNode } from 'react';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { BotGlyph, Button, Tooltip } from '@canopy/ui-shared/components';
import { SettingsIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { OrchestratorOverlay } from '../orchestrator/OrchestratorOverlay';
import { OrchestratorTopBar } from '../orchestrator/OrchestratorTopBar';

export interface BotWorkspaceFrameProps {
  /** An active custom Bot (`findActiveCustomBot`). */
  readonly bot: BotRecord;
  /** Mobile full-screen treatment: the top bar's close button. */
  readonly mobile?: boolean;
  readonly onClose: () => void;
  readonly onOpenSettings?: () => void;
  readonly testIdPrefix: string;
  readonly children: ReactNode;
  /** Wraps the glyph and name, as the button that opens the Work panel. */
  readonly wrapIdentity?: (identity: ReactNode) => ReactNode;
  /** Beside the page body: the Bot's Work panel while it is open. */
  readonly aside?: ReactNode;
}

/**
 * A custom Bot's page on a remote host (BOTS-09): the desktop's top bar with
 * the Bot's own glyph and name over the page body, its Primary chat or a
 * note that its chats can't load there.
 */
export function BotWorkspaceFrame({
  bot,
  mobile = false,
  onClose,
  onOpenSettings,
  testIdPrefix,
  children,
  wrapIdentity,
  aside,
}: BotWorkspaceFrameProps): JSX.Element {
  return (
    <OrchestratorOverlay
      extent="overlay"
      testId={`${testIdPrefix}-overlay`}
      titlebar={
        <OrchestratorTopBar
          presentation="content"
          testIdPrefix={testIdPrefix}
          mobile={mobile}
          onClose={onClose}
          actions={
            onOpenSettings === undefined ? undefined : (
              // The button shows only an icon; the mask hides its accessible
              // name, which holds the Bot's name.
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
            )
          }
          identity={{
            name: bot.name,
            glyph: <BotGlyph value={bot.glyph} size="xs" />,
          }}
          {...(wrapIdentity === undefined ? {} : { wrapIdentity })}
        />
      }
    >
      {aside === undefined || aside === null ? (
        children
      ) : (
        // The container query reads the wrapper's width; the row is its child.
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
