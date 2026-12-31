'use client';

import { useId, type JSX, type ReactNode, type Ref } from 'react';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
} from '@canopy/protocol/canopy-core/core';
import {
  BotGlyphControl,
  FormField,
  type BotAvatarGenerator,
  SettingsMultiSelect,
  TextArea,
  TextInput,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  BOT_SETTINGS_COPY,
  NEW_BOT_COPY,
  NEW_BOT_FIELD_ERRORS,
} from './bots-copy';

export interface BotIdentityProject {
  readonly id: string;
  readonly name: string;
}

type NameError = 'required' | 'too_long' | 'taken' | null;
type DescriptionError = 'too_long' | 'one_line' | null;

export interface BotIdentityFieldsProps {
  readonly layout?: 'form' | 'profile';
  readonly name: string;
  readonly description: string;
  readonly glyph: BotGlyph;
  readonly pins: readonly string[];
  readonly nameError: NameError;
  readonly descriptionError: DescriptionError;
  readonly disabled: boolean;
  readonly onNameChange: (name: string) => void;
  readonly onDescriptionChange: (description: string) => void;
  readonly onGlyphChange: (glyph: BotGlyph) => void;
  readonly onPinsChange: (pins: readonly string[]) => void;
  readonly projects: readonly BotIdentityProject[];
  readonly pinsNote?: string;
  readonly testIdPrefix: string;
  readonly nameRef?: Ref<HTMLInputElement>;
  readonly afterName?: ReactNode;
  readonly renderDetails?: (details: ReactNode) => ReactNode;
  readonly generateAvatar?: BotAvatarGenerator;
}

function nameMessage(error: NameError): string | null {
  switch (error) {
    case 'required':
      return NEW_BOT_FIELD_ERRORS.nameRequired;
    case 'too_long':
      return NEW_BOT_FIELD_ERRORS.nameTooLong;
    case 'taken':
      return NEW_BOT_FIELD_ERRORS.nameTaken;
    case null:
      return null;
  }
}

function descriptionMessage(error: DescriptionError): string | null {
  switch (error) {
    case 'one_line':
      return NEW_BOT_FIELD_ERRORS.descriptionOneLine;
    case 'too_long':
      return NEW_BOT_FIELD_ERRORS.descriptionTooLong;
    case null:
      return null;
  }
}

export function BotIdentityFields({
  layout = 'form',
  name,
  description,
  glyph,
  pins,
  nameError,
  descriptionError,
  disabled,
  onNameChange,
  onDescriptionChange,
  onGlyphChange,
  onPinsChange,
  projects,
  pinsNote,
  testIdPrefix: prefix,
  nameRef,
  afterName,
  renderDetails,
  generateAvatar,
}: BotIdentityFieldsProps): JSX.Element {
  const id = useId();
  const nameText = nameMessage(nameError);
  const descriptionText = descriptionMessage(descriptionError);
  const profile = layout === 'profile';
  const avatar = (
    <BotGlyphControl
      size={profile ? 'lg' : 'md'}
      value={glyph}
      onChange={onGlyphChange}
      disabled={disabled}
      generateAvatar={generateAvatar}
    />
  );
  return (
    <>
      {profile && <div className="flex justify-center">{avatar}</div>}
      <div className="flex items-end gap-3">
        {!profile && avatar}
        <div className="min-w-0 flex-1">
          <FormField
            label={NEW_BOT_COPY.name}
            id={`${id}-name`}
            errorId={`${id}-name-error`}
            error={
              nameText === null ? null : (
                <span data-testid={`${prefix}-name-error`}>{nameText}</span>
              )
            }
          >
            <TextInput
              ref={nameRef}
              id={`${id}-name`}
              density={profile ? 'default' : 'settings'}
              value={name}
              placeholder={NEW_BOT_COPY.namePlaceholder}
              maxLength={BOT_NAME_MAX_LENGTH}
              disabled={disabled}
              onChange={(event): void => onNameChange(event.target.value)}
              aria-describedby={
                nameText === null ? undefined : `${id}-name-error`
              }
              aria-invalid={nameText === null ? undefined : true}
              data-testid={`${prefix}-name`}
              autoComplete="off"
              spellCheck={false}
            />
          </FormField>
        </div>
      </div>
      {afterName}
      {(renderDetails ?? identity)(
        <BotIdentityDetails
          profile={profile}
          id={id}
          prefix={prefix}
          description={description}
          descriptionText={descriptionText}
          pins={pins}
          projects={projects}
          {...(pinsNote === undefined ? {} : { pinsNote })}
          disabled={disabled}
          onDescriptionChange={onDescriptionChange}
          onPinsChange={onPinsChange}
        />,
      )}
    </>
  );
}

function identity(details: ReactNode): ReactNode {
  return details;
}

function BotIdentityDetails({
  profile,
  id,
  prefix,
  description,
  descriptionText,
  pins,
  projects,
  pinsNote,
  disabled,
  onDescriptionChange,
  onPinsChange,
}: {
  readonly profile: boolean;
  readonly id: string;
  readonly prefix: string;
  readonly description: string;
  readonly descriptionText: string | null;
  readonly pins: readonly string[];
  readonly projects: readonly BotIdentityProject[];
  readonly pinsNote?: string;
  readonly disabled: boolean;
  readonly onDescriptionChange: (description: string) => void;
  readonly onPinsChange: (pins: readonly string[]) => void;
}): JSX.Element {
  const descriptionProps = {
    id: `${id}-description`,
    value: description,
    placeholder: NEW_BOT_COPY.descriptionPlaceholder,
    maxLength: BOT_DESCRIPTION_MAX_LENGTH,
    disabled,
    'aria-describedby':
      descriptionText === null ? undefined : `${id}-description-error`,
    'aria-invalid': descriptionText === null ? undefined : true,
    'data-testid': `${prefix}-description`,
    autoComplete: 'off',
  };
  return (
    <>
      <FormField
        label={
          profile ? BOT_SETTINGS_COPY.description : NEW_BOT_COPY.description
        }
        id={`${id}-description`}
        description={profile ? undefined : NEW_BOT_COPY.descriptionHelp}
        errorId={`${id}-description-error`}
        error={
          descriptionText === null ? null : (
            <span data-testid={`${prefix}-description-error`}>
              {descriptionText}
            </span>
          )
        }
      >
        {profile ? (
          <TextArea
            {...descriptionProps}
            rows={4}
            rowsAsMinimum
            onChange={(event) => onDescriptionChange(event.target.value)}
          />
        ) : (
          <TextInput
            {...descriptionProps}
            density="settings"
            onChange={(event) => onDescriptionChange(event.target.value)}
          />
        )}
      </FormField>
      <BotPinsField
        profile={profile}
        pins={pins}
        projects={projects}
        {...(pinsNote === undefined ? {} : { note: pinsNote })}
        disabled={disabled}
        onPinsChange={onPinsChange}
        testIdPrefix={prefix}
      />
    </>
  );
}

interface BotPinsSelectProps {
  readonly appearance?: 'form' | 'field';
  readonly id?: string;
  readonly pins: readonly string[];
  readonly projects: readonly BotIdentityProject[];
  readonly disabled: boolean;
  readonly onPinsChange: (pins: readonly string[]) => void;
  readonly testIdPrefix: string;
}

export function BotPinsSelect({
  appearance = 'field',
  id,
  pins,
  projects,
  disabled,
  onPinsChange,
  testIdPrefix: prefix,
}: BotPinsSelectProps): JSX.Element {
  return (
    <SettingsMultiSelect
      appearance={appearance}
      id={id}
      aria-label={NEW_BOT_COPY.pins}
      options={projects.map((project, index) => ({
        value: project.id,
        label: project.name,
        testId: `${prefix}-pin-${index}`,
      }))}
      values={pins}
      onValuesChange={onPinsChange}
      summary={(): string => NEW_BOT_COPY.pinsNone}
      disabled={disabled}
      maskLabels
      summarizeByLabel
      data-testid={`${prefix}-pins`}
    />
  );
}

function BotPinsField({
  note,
  profile,
  ...props
}: BotPinsSelectProps & {
  readonly note?: string;
  readonly profile: boolean;
}): JSX.Element | null {
  const id = useId();
  const hasProjects = props.projects.length > 0;
  if (!hasProjects && note === undefined) return null;
  const hint =
    note === undefined ? null : (
      <p
        className={`text-xs fg-tertiary ${REPLAY_MASK_CLASS}`}
        data-testid={`${props.testIdPrefix}-pins-note`}
      >
        {note}
      </p>
    );
  return (
    <FormField
      label={NEW_BOT_COPY.pins}
      id={`${id}-pins`}
      description={profile ? undefined : NEW_BOT_COPY.pinsHelp}
    >
      {hasProjects ? (
        <BotPinsSelect
          {...props}
          id={`${id}-pins`}
          appearance={profile ? 'form' : 'field'}
        />
      ) : null}
      {hint}
    </FormField>
  );
}
