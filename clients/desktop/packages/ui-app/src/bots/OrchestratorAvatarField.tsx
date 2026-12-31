'use client';

import { useId, type JSX } from 'react';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { BOT_NAME_MAX_LENGTH } from '@canopy/protocol/canopy-core/core';
import type { DefaultBotIdentityControls } from '@canopy/app-state/bots';
import {
  BotGlyphControl,
  Button,
  FormField,
  Notice,
  TextInput,
  type BotAvatarGenerator,
} from '@canopy/ui-shared/components';
import { botSettingsFailureCopy } from './BotSettingsDialog';
import { BotPinsSelect, type BotIdentityProject } from './BotIdentityFields';
import { NEW_BOT_COPY, NEW_BOT_FIELD_ERRORS } from './bots-copy';

export interface OrchestratorAvatarFieldProps {
  readonly avatar: DefaultBotIdentityControls;
  readonly generateAvatar?: BotAvatarGenerator;
  readonly disabled?: boolean;
  readonly testIdPrefix: string;
}

export function OrchestratorAvatarField({
  avatar,
  generateAvatar,
  disabled = false,
  testIdPrefix: prefix,
}: OrchestratorAvatarFieldProps): JSX.Element | null {
  if (!avatar.editable) return null;
  return (
    <div
      className="flex justify-center"
      data-testid={`${prefix}-settings-avatar`}
    >
      <BotGlyphControl
        size="lg"
        value={avatar.glyph}
        onChange={avatar.setGlyph}
        disabled={disabled || avatar.saving}
        generateAvatar={generateAvatar}
      />
    </div>
  );
}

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
    <FormField
      label={NEW_BOT_COPY.name}
      id={`${id}-name`}
      description={`It still answers to ${ORCHESTRATOR_LABEL} in chats and Slack`}
      errorId={`${id}-name-error`}
      error={error}
      dataTestId={`${prefix}-settings-name`}
      trailingAction={
        identity.canResetName ? (
          <Button
            variant="link"
            disabled={off}
            onClick={identity.resetName}
            data-testid={`${prefix}-settings-name-reset`}
          >
            Reset
          </Button>
        ) : null
      }
    >
      {(control) => (
        <TextInput
          {...control}
          value={identity.name}
          placeholder={ORCHESTRATOR_LABEL}
          maxLength={BOT_NAME_MAX_LENGTH}
          disabled={off}
          onChange={(event): void => identity.setName(event.target.value)}
          data-testid={`${prefix}-settings-name-input`}
          autoComplete="off"
          spellCheck={false}
        />
      )}
    </FormField>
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
  const id = useId();
  if (!identity.editable || projects.length === 0) return null;
  return (
    <FormField
      label={NEW_BOT_COPY.pins}
      id={`${id}-pins`}
      dataTestId={`${prefix}-settings-pins-row`}
    >
      <BotPinsSelect
        id={`${id}-pins`}
        appearance="form"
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
    </FormField>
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
