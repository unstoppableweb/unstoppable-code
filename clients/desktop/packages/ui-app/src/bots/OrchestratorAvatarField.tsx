'use client';

import { useId, type JSX } from 'react';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { BOT_NAME_MAX_LENGTH } from '@canopy/protocol/canopy-core/core';
import type { DefaultBotIdentityControls } from '@canopy/app-state/bots';
import {
  BotGlyphControl,
  Button,
  FieldError,
  Notice,
  SettingsRowsRow,
  TextInput,
  type BotAvatarGenerator,
} from '@canopy/ui-shared/components';
import { botSettingsFailureCopy } from './BotSettingsDialog';
import { BotPinsSelect, type BotIdentityProject } from './BotIdentityFields';
import { NEW_BOT_COPY, NEW_BOT_FIELD_ERRORS } from './bots-copy';

export interface OrchestratorAvatarFieldProps {
  readonly avatar: DefaultBotIdentityControls;
  /** The host's avatar generation (CAN-9946); absent, no Generate tab. */
  readonly generateAvatar?: BotAvatarGenerator;
  readonly disabled?: boolean;
  readonly testIdPrefix: string;
}

/**
 * The Orchestrator's avatar (CAN-10020): a custom Bot's avatar picker for
 * the default Bot, saved with its settings' Save. Nothing shows where the
 * host can't save it.
 */
export function OrchestratorAvatarField({
  avatar,
  generateAvatar,
  disabled = false,
  testIdPrefix: prefix,
}: OrchestratorAvatarFieldProps): JSX.Element | null {
  if (!avatar.editable) return null;
  return (
    <SettingsRowsRow
      label="Avatar"
      description={`Shown in the sidebar and on ${ORCHESTRATOR_LABEL}'s page.`}
      dataTestId={`${prefix}-settings-avatar`}
      control={
        <BotGlyphControl
          value={avatar.glyph}
          onChange={avatar.setGlyph}
          disabled={disabled || avatar.saving}
          generateAvatar={generateAvatar}
        />
      }
    />
  );
}

/**
 * The Orchestrator's name (CAN-10062): a display name only, saved with its
 * settings' Save. It keeps answering to "Orchestrator" in chats and Slack;
 * a blank name or Reset goes back to "Orchestrator". Nothing shows where
 * the host can't save it.
 */
export function OrchestratorNameField({
  identity,
  disabled = false,
  testIdPrefix: prefix,
}: {
  readonly identity: DefaultBotIdentityControls;
  readonly disabled?: boolean;
  readonly testIdPrefix: string;
}): JSX.Element | null {
  const id = useId();
  if (!identity.editable) return null;
  const error =
    identity.nameError === 'taken'
      ? NEW_BOT_FIELD_ERRORS.nameTaken
      : identity.nameError === 'too_long'
        ? NEW_BOT_FIELD_ERRORS.nameTooLong
        : null;
  const off = disabled || identity.saving;
  return (
    <SettingsRowsRow
      label="Name"
      htmlFor={`${id}-name`}
      description={`Shown in the sidebar and on its page. Chats and Slack still know it as ${ORCHESTRATOR_LABEL}.`}
      dataTestId={`${prefix}-settings-name`}
      control={
        <div className="flex items-center gap-2">
          <TextInput
            id={`${id}-name`}
            density="settings"
            value={identity.name}
            placeholder={ORCHESTRATOR_LABEL}
            maxLength={BOT_NAME_MAX_LENGTH}
            disabled={off}
            onChange={(event): void => identity.setName(event.target.value)}
            aria-describedby={error === null ? undefined : `${id}-name-error`}
            aria-invalid={error === null ? undefined : true}
            data-testid={`${prefix}-settings-name-input`}
            autoComplete="off"
            spellCheck={false}
          />
          {identity.canResetName ? (
            <Button
              variant="ghost"
              size="compact"
              disabled={off}
              onClick={identity.resetName}
              data-testid={`${prefix}-settings-name-reset`}
            >
              Reset
            </Button>
          ) : null}
        </div>
      }
    >
      {error === null ? null : (
        <FieldError
          id={`${id}-name-error`}
          data-testid={`${prefix}-settings-name-error`}
        >
          {error}
        </FieldError>
      )}
    </SettingsRowsRow>
  );
}

/**
 * The default Bot's pinned projects (CAN-10646 S-C), saved with its
 * settings' Save: the picker a custom Bot's General has. Pins are its focus,
 * not a fence: it still works in every project. Nothing shows where the
 * host can't save them or there is no project to offer.
 */
export function OrchestratorPinsField({
  identity,
  projects,
  disabled = false,
  testIdPrefix: prefix,
}: {
  readonly identity: DefaultBotIdentityControls;
  /** Projects the person can pin it to. */
  readonly projects: readonly BotIdentityProject[];
  readonly disabled?: boolean;
  readonly testIdPrefix: string;
}): JSX.Element | null {
  if (!identity.editable || projects.length === 0) return null;
  return (
    <SettingsRowsRow
      label={NEW_BOT_COPY.pins}
      description="Also shows it under these projects. It still works in every project."
      dataTestId={`${prefix}-settings-pins-row`}
      control={
        <BotPinsSelect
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
      }
    />
  );
}

/**
 * Why the Orchestrator's avatar, name or pins weren't saved, above the settings'
 * footer so it shows on every tab: a refused save leaves the rest unsaved
 * too.
 */
export function OrchestratorAvatarSaveFailure({
  avatar,
  testIdPrefix: prefix,
}: {
  readonly avatar: DefaultBotIdentityControls;
  readonly testIdPrefix: string;
}): JSX.Element | null {
  if (avatar.failure === null) return null;
  return (
    <div className="px-5 pb-3">
      <Notice
        intent="attention"
        announcement="assertive"
        title="Not saved"
        data-testid={`${prefix}-settings-avatar-failure`}
      >
        {botSettingsFailureCopy(avatar.failure)}
      </Notice>
    </div>
  );
}
