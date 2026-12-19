'use client';

import { useCallback, useEffect, useId, useState, type JSX } from 'react';
import {
  isBotModeAbove,
  orgBotModePolicyFromConfig,
  BOT_MODES,
  type BotMode,
  type OrgBotModePolicy,
} from '@canopy/protocol/bots/bot-mode';
import type { OrganizationDetail } from '@canopy/protocol/settings/organization';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
  SETTINGS_CARD_SUBTITLE_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import {
  ErrorBanner,
  FormField,
  Heading,
  Notice,
  SettingsSelect,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import {
  AutopilotConfirm,
  BotModeChoices,
  BotModeChoicesSkeleton,
} from '../../bots/bot-mode/BotModeChoices';
import { BOT_MODE_COPY, botModeLabel } from '../../bots/bot-mode/bot-mode-copy';
import { useSettingsBotModesEnabled, useSettingsClient } from '../host';
import { useSettingsErrorCopy, type SettingsFailure } from '../errors';
import { getOrganizationConfig, updateOrganizationBotModes } from './team-api';

const BOT_MODES_ERROR_SCOPE = 'settings.organization.bot-modes';

const HIGHEST_MODE: BotMode = BOT_MODES[BOT_MODES.length - 1] ?? 'autopilot';

const MAX_OPTIONS: readonly SettingsSelectOption<BotMode>[] = BOT_MODES.map(
  (mode) => ({
    value: mode,
    label: BOT_MODE_COPY[mode].label,
    testId: `team-bot-modes-max-${mode}`,
  }),
);

interface TeamBotModesSectionProps {
  readonly detail: OrganizationDetail;
}

/**
 * Organization settings › Policies › Bot modes (CAN-10158): the default mode
 * for members' Bots in this organization and the highest mode they can use.
 * Owners and admins only (the Policies block it sits in); members read the
 * values in their own Settings › Permissions. Shown while Bot modes are
 * rolled out for the host.
 */
export function TeamBotModesSection({
  detail,
}: TeamBotModesSectionProps): JSX.Element | null {
  if (!useSettingsBotModesEnabled()) return null;
  return <TeamBotModesCard key={detail.id} detail={detail} />;
}

/** The change waiting for the typed Autopilot confirmation. */
type PendingMax = { readonly max: BotMode } | null;

function TeamBotModesCard({ detail }: TeamBotModesSectionProps): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(BOT_MODES_ERROR_SCOPE);
  const maxId = useId();
  const [policy, setPolicy] = useState<OrgBotModePolicy | null>(null);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [saving, setSaving] = useState(false);
  const [pendingMax, setPendingMax] = useState<PendingMax>(null);
  const [loweredDefault, setLoweredDefault] = useState<BotMode | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const orgId = detail.id;

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    getOrganizationConfig(client, orgId)
      .then((config) => {
        if (!cancelled) setPolicy(orgBotModePolicyFromConfig(config));
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(errorCopy.loadFailure(err));
      });
    return (): void => {
      cancelled = true;
    };
  }, [client, orgId, errorCopy, loadAttempt]);

  const save = useCallback(
    async (
      modes: {
        readonly botDefaultMode?: BotMode | null;
        readonly botMaxMode?: BotMode | null;
      },
      /** The default this write lowers to fit the maximum, if any. */
      lowersDefaultTo: BotMode | null = null,
    ): Promise<void> => {
      setSaving(true);
      setError(null);
      setLoweredDefault(null);
      try {
        const config = await updateOrganizationBotModes(client, orgId, modes);
        setPolicy(orgBotModePolicyFromConfig(config));
        setLoweredDefault(lowersDefaultTo);
      } catch (err) {
        setError(errorCopy.actionFailure(err, { action: 'save Bot modes' }));
        // What is saved decides what shows, including after a lost reply.
        setLoadAttempt((attempt) => attempt + 1);
      } finally {
        setSaving(false);
      }
    },
    [client, orgId, errorCopy],
  );

  // An unset maximum allows every mode.
  const max = policy?.maxMode ?? HIGHEST_MODE;

  const chooseMax = (next: BotMode): void => {
    if (policy === null) return;
    if (next === max) {
      setPendingMax(null);
      return;
    }
    if (next === 'autopilot') {
      setPendingMax({ max: next });
      return;
    }
    setPendingMax(null);
    applyMax(next);
  };

  const applyMax = (next: BotMode): void => {
    const current = policy?.defaultMode ?? null;
    // The server refuses a default above the maximum: lowering the maximum
    // below the default lowers the default with it, in the same write.
    const lowers = current !== null && isBotModeAbove(current, next);
    void save(
      lowers
        ? { botMaxMode: next, botDefaultMode: next }
        : { botMaxMode: next },
      lowers ? next : null,
    );
  };

  return (
    <section
      className={SETTINGS_CARD_CLASS}
      data-testid="team-bot-modes-section"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <Heading level={2} variant="section">
          Bot modes
        </Heading>
        <p className={SETTINGS_CARD_SUBTITLE_CLASS}>
          How much members’ Bots do on their own while they work in{' '}
          {detail.name}.
        </p>
      </div>
      <div className={SETTINGS_CARD_GROUP_CLASS}>
        <div className="flex flex-col gap-5 px-4">
          <ErrorBanner
            errorSource="team-bot-modes-load"
            error={loadError?.copy}
            details={loadError?.details}
            onRetry={(): void => setLoadAttempt((attempt) => attempt + 1)}
          />
          <ErrorBanner
            errorSource="team-bot-modes-save"
            error={error?.copy}
            details={error?.details}
          />
          {policy === null ? (
            loadError === null ? (
              <BotModeChoicesSkeleton
                label="Loading Bot modes"
                testId="team-bot-modes-skeleton"
              />
            ) : null
          ) : (
            <>
              <div className="flex flex-col gap-3">
                <Heading level={3} variant="label">
                  Default mode for Bots in {detail.name}
                </Heading>
                <BotModeChoices
                  key={`default-${policy.defaultMode ?? 'none'}`}
                  label="Default mode for Bots in this organization"
                  autopilotConfirm="typed"
                  autopilotHeading="With Autopilot, Bots handle these on their own:"
                  value={policy.defaultMode}
                  max={max}
                  limitCopy="Above the highest mode members can use"
                  disabled={saving}
                  onChange={(mode): void => {
                    void save({ botDefaultMode: mode });
                  }}
                  useDefault={{
                    label: 'Not set',
                    description: 'Members’ Bots use each member’s own default.',
                  }}
                  testIdPrefix="team-bot-modes-default"
                />
              </div>
              <FormField
                label="Highest mode members can use"
                id={maxId}
                description="Members’ Bots never go above it, whatever their own settings say."
              >
                <SettingsSelect<BotMode>
                  id={maxId}
                  options={MAX_OPTIONS}
                  value={pendingMax?.max ?? max}
                  disabled={saving}
                  busy={saving}
                  onValueChange={chooseMax}
                  data-testid="team-bot-modes-max"
                />
              </FormField>
              {pendingMax === null ? null : (
                <AutopilotConfirm
                  testIdPrefix="team-bot-modes-max"
                  confirmLabel="Raise the limit"
                  confirm="typed"
                  heading="With Autopilot, Bots handle these on their own:"
                  onConfirm={(): void => {
                    setPendingMax(null);
                    applyMax(pendingMax.max);
                  }}
                />
              )}
              {loweredDefault === null ? null : (
                <Notice
                  intent="attention"
                  data-testid="team-bot-modes-default-lowered"
                >
                  The default is now {botModeLabel(loweredDefault)}, so it stays
                  within the highest mode.
                </Notice>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
