import type { JSX } from 'react';
import {
  clampThinkingLevelToDeclared,
  isThinkingLevel,
} from '@canopy/protocol/thinking';
import { Badge } from '../primitives/Badge';

export interface PendingTurnSettingApplication {
  readonly model: 'live' | 'next_turn';
  readonly thinkingLevel: 'live' | 'next_turn';
}

export interface PendingTurnAppliedSettings {
  readonly model?: string;
  readonly thinkingLevel?: string;
}

export interface PendingTurnSettings {
  readonly model: boolean;
  readonly thinkingLevel: boolean;
}

export interface PendingTurnSettingsInput {
  readonly turnActive: boolean;
  readonly settingApplication?: PendingTurnSettingApplication;
  readonly turnSettings?: PendingTurnAppliedSettings;
  readonly selected: PendingTurnAppliedSettings;
  readonly supportedThinkingLevels?: readonly string[];
}

function appliedThinkingLevel(
  selected: string | undefined,
  supported: readonly string[] | undefined,
): string | undefined {
  if (selected === undefined || supported === undefined) return selected;
  if (supported.includes(selected)) return selected;
  const declared = supported.filter(isThinkingLevel);
  return isThinkingLevel(selected) && declared.length > 0
    ? clampThinkingLevelToDeclared(selected, declared)
    : selected;
}

export function pendingTurnSettings(
  input: PendingTurnSettingsInput,
): PendingTurnSettings | null {
  const {
    turnActive,
    settingApplication,
    turnSettings,
    selected,
    supportedThinkingLevels,
  } = input;
  if (!turnActive || !settingApplication || !turnSettings) return null;
  const pending = (
    application: 'live' | 'next_turn',
    applied: string | undefined,
    current: string | undefined,
  ): boolean =>
    application === 'next_turn' &&
    applied !== undefined &&
    current !== undefined &&
    applied !== current;
  const model = pending(
    settingApplication.model,
    turnSettings.model,
    selected.model,
  );
  const thinkingLevel = pending(
    settingApplication.thinkingLevel,
    turnSettings.thinkingLevel,
    appliedThinkingLevel(selected.thinkingLevel, supportedThinkingLevels),
  );
  return model || thinkingLevel ? { model, thinkingLevel } : null;
}

export function pendingTurnSettingsDescription(
  pending: PendingTurnSettings,
): string {
  return pending.model && pending.thinkingLevel
    ? 'The model and thinking level changes apply to the next message.'
    : pending.model
      ? 'The model change applies to the next message.'
      : 'The thinking level change applies to the next message.';
}

export interface PendingTurnSettingsHintProps {
  readonly pending: PendingTurnSettings | null;
  readonly className?: string;
  readonly 'data-testid'?: string;
}

export function PendingTurnSettingsHint({
  pending,
  className,
  'data-testid': testId = 'pending-turn-settings-hint',
}: PendingTurnSettingsHintProps): JSX.Element | null {
  if (!pending) return null;
  const description = pendingTurnSettingsDescription(pending);
  return (
    <Badge
      tone="info"
      title={description}
      data-testid={testId}
      {...(className ? { className } : {})}
    >
      Applies to next message
    </Badge>
  );
}
