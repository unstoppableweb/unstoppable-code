'use client';

import { useId, type JSX } from 'react';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { BOT_NAME_MAX_LENGTH } from '@canopy/protocol/canopy-core/core';
import type { DefaultBotIdentityControls } from '@canopy/app-state/bots';
import {
  BotGlyphControl,
  Button,
  FieldError,
  FORM_FIELD_DESCRIPTION_CLASS,
  Notice,
  SettingsRowsRow,
  TextInput,
  type BotAvatarGenerator,
} from '@canopy/ui-shared/components';
import { botSettingsFailureCopy } from './BotSettingsDialog';
import {
  BotDescriptionField,
  BotPinsSelect,
  type BotIdentityProject,
} from './BotIdentityFields';
import {
  BOT_SETTINGS_COPY,
  DEFAULT_BOT_SETTINGS_COPY,
  NEW_BOT_COPY,
  NEW_BOT_FIELD_ERRORS,
} from './bots-copy';

export interface OrchestratorIdentityFieldProps {
  readonly identity: DefaultBotIdentityControls;
  readonly generateAvatar?: BotAvatarGenerator;
  readonly disabled?: boolean;
  readonly testIdPrefix: string;
}

export function OrchestratorIdentityField({
  identity,
  generateAvatar,
  disabled = false,
  testIdPrefix: prefix,
}: OrchestratorIdentityFieldProps): JSX.Element | null {
  const id = useId();
  if (!identity.editable) return null;
  const error =
    identity.nameError === 'taken'
      ? NEW_BOT_FIELD_ERRORS.nameTaken
      : identity.nameError === 'too_long'
        ? NEW_BOT_FIELD_ERRORS.nameTooLong
        : null;
  const off = disabled || identity.saving;
  const typed = identity.name.trim();
  const renamed =
    identity.canResetName || (typed !== '' && typed !== ORCHESTRATOR_LABEL);
  const note =
    error === null && renamed ? DEFAULT_BOT_SETTINGS_COPY.alsoAnswersTo : null;
  const described = [
    error === null ? null : `${id}-name-error`,
    note === null ? null : `${id}-name-note`,
  ].filter((part) => part !== null);
  return (
    <>
      <SettingsRowsRow
        label={NEW_BOT_COPY.avatar}
        dataTestId={`${prefix}-settings-avatar`}
        control={
          <div className="w-72 max-w-full">
            <div className="-ml-0.5 flex">
              <BotGlyphControl
                value={identity.glyph}
                botId={APP_ADVISOR_BOT_ID}
                onChange={identity.setGlyph}
                disabled={off}
                generateAvatar={generateAvatar}
              />
            </div>
          </div>
        }
      />
      <SettingsRowsRow
        label={NEW_BOT_COPY.name}
        htmlFor={`${id}-name`}
        dataTestId={`${prefix}-settings-name`}
        contentGap="tight"
        control={
          <div className="w-72 max-w-full">
            <TextInput
              id={`${id}-name`}
              density="settings"
              aria-describedby={
                described.length === 0 ? undefined : described.join(' ')
              }
              aria-invalid={error === null ? undefined : true}
              value={identity.name}
              placeholder={ORCHESTRATOR_LABEL}
              maxLength={BOT_NAME_MAX_LENGTH}
              disabled={off}
              onChange={(event): void => identity.setName(event.target.value)}
              data-testid={`${prefix}-settings-name-input`}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
        }
      >
        {error === null && note === null ? null : (
          <div className="flex w-72 max-w-full flex-col gap-1 self-end">
            {error === null ? null : (
              <FieldError
                id={`${id}-name-error`}
                data-testid={`${prefix}-settings-name-error`}
              >
                {error}
              </FieldError>
            )}
            {note === null && !identity.canResetName ? null : (
              <span
                className={`flex items-baseline justify-between gap-2 ${FORM_FIELD_DESCRIPTION_CLASS}`}
              >
                <span id={`${id}-name-note`}>{note}</span>
                {identity.canResetName ? (
                  <Button
                    variant="link"
                    disabled={off}
                    onClick={identity.resetName}
                    data-testid={`${prefix}-settings-name-reset`}
                  >
                    Reset
                  </Button>
                ) : null}
              </span>
            )}
          </div>
        )}
      </SettingsRowsRow>
      <BotDescriptionField
        id={id}
        profile
        description={identity.description}
        error={
          identity.descriptionTooLong
            ? NEW_BOT_FIELD_ERRORS.descriptionTooLong
            : null
        }
        disabled={off}
        onDescriptionChange={identity.setDescription}
        testIdPrefix={`${prefix}-settings`}
      />
    </>
  );
}

export function OrchestratorPinsField({
  identity,
  projects,
  disabled = false,
  testIdPrefix: prefix,
}: {
  readonly identity: DefaultBotIdentityControls;
  readonly projects: readonly BotIdentityProject[];
  readonly disabled?: boolean;
  readonly testIdPrefix: string;
}): JSX.Element | null {
  if (!identity.editable || projects.length === 0) return null;
  return (
    <SettingsRowsRow
      label={NEW_BOT_COPY.pins}
      description={DEFAULT_BOT_SETTINGS_COPY.pinsNote}
      dataTestId={`${prefix}-settings-pins-row`}
      control={
        <div className="w-72 max-w-full">
          <BotPinsSelect
            fill
            pins={identity.pins}
            projects={projects}
            disabled={disabled || identity.saving}
            onPinsChange={(picked): void =>
              identity.setPins(
                picked,
                projects.map((project) => project.id),
              )
            }
            testIdPrefix={`${prefix}-settings`}
          />
        </div>
      }
    />
  );
}

export function OrchestratorAvatarSaveFailure({
  avatar,
  testIdPrefix: prefix,
}: {
  readonly avatar: DefaultBotIdentityControls;
  readonly testIdPrefix: string;
}): JSX.Element | null {
  if (avatar.failure === null) return null;
  return (
    <Notice
      intent="attention"
      announcement="assertive"
      title={BOT_SETTINGS_COPY.saveFailedTitle}
      data-testid={`${prefix}-settings-avatar-failure`}
    >
      {botSettingsFailureCopy(avatar.failure)}
    </Notice>
  );
}
