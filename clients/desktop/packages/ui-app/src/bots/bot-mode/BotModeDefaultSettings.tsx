'use client';

import type { JSX } from 'react';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import {
  ErrorState,
  Heading,
  Notice,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsRowsValue,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { botModeLabel } from './bot-mode-copy';
import { BotModeChoices, BotModeChoicesSkeleton } from './BotModeChoices';

/** The organization's Bot mode settings as a member sees them. */
export interface BotModeOrgValues {
  readonly name: string;
  /** False when they couldn't be read: the window assumes the safe limit. */
  readonly known: boolean;
  readonly defaultMode: BotMode | null;
  readonly maxMode: BotMode | null;
}

export interface BotModeDefaultSettingsProps {
  /** The saved default; `null` while it is read or when it couldn't be. */
  readonly value: BotMode | null;
  readonly loadFailed: boolean;
  readonly onRetry: () => void;
  readonly saving: boolean;
  readonly saveFailed: boolean;
  readonly onChange: (mode: BotMode) => void;
  /** The organization you work in; `null` in Personal. */
  readonly org: BotModeOrgValues | null;
}

/**
 * Settings › Permissions › Bot modes: your default mode for your Bots, and,
 * while you work in an organization, the organization's values (read-only
 * here; owners and admins change them in Organization settings › Policies).
 * Your default applies in every workspace, so the organization's limit
 * doesn't disable its choices; it caps it where you work.
 */
export function BotModeDefaultSettings({
  value,
  loadFailed,
  onRetry,
  saving,
  saveFailed,
  onChange,
  org,
}: BotModeDefaultSettingsProps): JSX.Element {
  return (
    <SettingsRowsSection
      title="Bot modes"
      description="How much your Bots do on their own. A Bot can have its own mode: click the mode next to its name."
      dataTestId="bot-mode-settings"
    >
      <div className="flex flex-col gap-5">
        {org === null ? null : <BotModeOrgRows org={org} />}
        <div className="flex flex-col gap-3">
          <Heading level={3} variant="label">
            Default mode for your Bots
          </Heading>
          {value === null ? (
            loadFailed ? (
              <ErrorState
                space="panel"
                message="Couldn’t load your default Bot mode."
                onRetry={onRetry}
                testId="bot-mode-personal-default-load-error"
                retryTestId="bot-mode-personal-default-retry"
              />
            ) : (
              <BotModeChoicesSkeleton
                label="Loading your default Bot mode"
                testId="bot-mode-personal-default-skeleton"
              />
            )
          ) : (
            <BotModeChoices
              label="Default mode for your Bots"
              autopilotConfirm="typed"
              autopilotHeading="With Autopilot, your Bots handle these on their own:"
              value={value}
              max={null}
              limitCopy=""
              disabled={saving}
              onChange={(mode): void => {
                if (mode !== null) onChange(mode);
              }}
              testIdPrefix="bot-mode-personal-default"
            />
          )}
          {saveFailed ? (
            <Notice
              intent="attention"
              announcement="assertive"
              data-testid="bot-mode-personal-default-save-failed"
            >
              Couldn’t save your default Bot mode. It shows what is saved now.
            </Notice>
          ) : null}
        </div>
      </div>
    </SettingsRowsSection>
  );
}

function BotModeOrgRows({
  org,
}: {
  readonly org: BotModeOrgValues;
}): JSX.Element {
  const name = <span className={REPLAY_MASK_CLASS}>{org.name}</span>;
  if (!org.known)
    return (
      <Notice intent="attention" data-testid="bot-mode-org-unknown">
        Couldn’t check {name}’s Bot modes. Until they load, your Bots use at
        most {botModeLabel('decides-small-things')} there.
      </Notice>
    );
  return (
    <SettingsRowsGroup dataTestId="bot-mode-org-values">
      <SettingsRowsRow
        fact
        label={<>Default mode for Bots in {name}</>}
        description={
          org.defaultMode === null
            ? 'Not set: your default applies.'
            : 'Your Bots use it instead of your default while you work here.'
        }
        control={
          <SettingsRowsValue dataTestId="bot-mode-org-default-value">
            {org.defaultMode === null
              ? 'Not set'
              : botModeLabel(org.defaultMode)}
          </SettingsRowsValue>
        }
      />
      <SettingsRowsRow
        fact
        label="Highest mode members can use"
        description="Your Bots never go above it while you work here. Owners and admins change these in Organization settings › Policies."
        control={
          <SettingsRowsValue dataTestId="bot-mode-org-max-value">
            {org.maxMode === null ? 'No limit' : botModeLabel(org.maxMode)}
          </SettingsRowsValue>
        }
      />
    </SettingsRowsGroup>
  );
}
