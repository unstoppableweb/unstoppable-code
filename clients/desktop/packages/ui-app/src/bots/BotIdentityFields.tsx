'use client';

import { useId, type JSX, type ReactNode, type Ref } from 'react';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
} from '@canopy/protocol/canopy-core/core';
import {
  BotGlyphControl,
  FieldError,
  FormField,
  type BotAvatarGenerator,
  SETTINGS_CONTROL_WIDTH_CLASS,
  SettingsMultiSelect,
  SettingsRowsGroup,
  SettingsRowsRow,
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

const PROFILE_CONTROL_CLASS = `${SETTINGS_CONTROL_WIDTH_CLASS.wide} max-w-full max-sm:w-screen`;
const PROFILE_MESSAGE_CLASS = `${SETTINGS_CONTROL_WIDTH_CLASS.wide} max-w-full max-sm:w-auto sm:ml-auto`;

type NameError = 'required' | 'too_long' | 'taken' | null;
type DescriptionError = 'too_long' | 'one_line' | null;

export interface BotIdentityFieldsProps {
  readonly layout?: 'form' | 'profile';
  readonly name: string;
  readonly description: string;
  readonly glyph: BotGlyph;
  readonly botId?: string;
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
  botId,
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
      value={glyph}
      botId={botId}
      onChange={onGlyphChange}
      disabled={disabled}
      generateAvatar={generateAvatar}
    />
  );
  const nameInput = (
    <TextInput
      ref={nameRef}
      id={`${id}-name`}
      density="settings"
      value={name}
      placeholder={NEW_BOT_COPY.namePlaceholder}
      maxLength={BOT_NAME_MAX_LENGTH}
      disabled={disabled}
      onChange={(event): void => onNameChange(event.target.value)}
      aria-describedby={nameText === null ? undefined : `${id}-name-error`}
      aria-invalid={nameText === null ? undefined : true}
      data-testid={`${prefix}-name`}
      autoComplete="off"
      spellCheck={false}
    />
  );
  const details = (renderDetails ?? identity)(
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
  );
  if (profile)
    return (
      <SettingsRowsGroup surface="compact">
        <SettingsRowsRow
          label={NEW_BOT_COPY.avatar}
          control={
            <div className={PROFILE_CONTROL_CLASS}>
              <div className="-ml-0.5 flex">{avatar}</div>
            </div>
          }
        />
        <SettingsRowsRow
          label={NEW_BOT_COPY.name}
          htmlFor={`${id}-name`}
          contentGap="tight"
          control={<div className={PROFILE_CONTROL_CLASS}>{nameInput}</div>}
        >
          {nameText === null ? null : (
            <div className={PROFILE_MESSAGE_CLASS}>
              <FieldError
                id={`${id}-name-error`}
                data-testid={`${prefix}-name-error`}
              >
                {nameText}
              </FieldError>
            </div>
          )}
        </SettingsRowsRow>
        {afterName}
        {details}
      </SettingsRowsGroup>
    );
  return (
    <>
      <div className="flex items-end gap-3">
        {avatar}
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
            {nameInput}
          </FormField>
        </div>
      </div>
      {afterName}
      {details}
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
  return (
    <>
      <BotDescriptionField
        id={id}
        profile={profile}
        description={description}
        error={descriptionText}
        disabled={disabled}
        onDescriptionChange={onDescriptionChange}
        testIdPrefix={prefix}
      />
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

export function BotDescriptionField({
  id,
  profile,
  description,
  error,
  disabled,
  onDescriptionChange,
  testIdPrefix: prefix,
}: {
  readonly id: string;
  readonly profile: boolean;
  readonly description: string;
  readonly error: string | null;
  readonly disabled: boolean;
  readonly onDescriptionChange: (description: string) => void;
  readonly testIdPrefix: string;
}): JSX.Element {
  const descriptionProps = {
    id: `${id}-description`,
    value: description,
    placeholder: NEW_BOT_COPY.descriptionPlaceholder,
    maxLength: BOT_DESCRIPTION_MAX_LENGTH,
    disabled,
    'aria-describedby': error === null ? undefined : `${id}-description-error`,
    'aria-invalid': error === null ? undefined : true,
    'data-testid': `${prefix}-description`,
    autoComplete: 'off',
  };
  if (profile)
    return (
      <SettingsRowsRow
        label={BOT_SETTINGS_COPY.description}
        htmlFor={`${id}-description`}
        align="top"
        contentGap="tight"
        control={
          <div className={PROFILE_CONTROL_CLASS}>
            <TextArea
              {...descriptionProps}
              density="settings"
              autoGrow
              onKeyDown={(event): void => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing)
                  event.preventDefault();
              }}
              onChange={(event): void =>
                onDescriptionChange(
                  event.target.value.replace(/\s*[\r\n]+\s*/g, ' '),
                )
              }
            />
          </div>
        }
      >
        {error === null ? null : (
          <div className={PROFILE_MESSAGE_CLASS}>
            <FieldError
              id={`${id}-description-error`}
              data-testid={`${prefix}-description-error`}
            >
              {error}
            </FieldError>
          </div>
        )}
      </SettingsRowsRow>
    );
  return (
    <FormField
      label={NEW_BOT_COPY.description}
      id={`${id}-description`}
      description={NEW_BOT_COPY.descriptionHelp}
      errorId={`${id}-description-error`}
      error={
        error === null ? null : (
          <span data-testid={`${prefix}-description-error`}>{error}</span>
        )
      }
    >
      <TextInput
        {...descriptionProps}
        density="settings"
        onChange={(event) => onDescriptionChange(event.target.value)}
      />
    </FormField>
  );
}

interface BotPinsSelectProps {
  readonly appearance?: 'form' | 'field';
  readonly fill?: boolean;
  readonly id?: string;
  readonly pins: readonly string[];
  readonly projects: readonly BotIdentityProject[];
  readonly disabled: boolean;
  readonly onPinsChange: (pins: readonly string[]) => void;
  readonly testIdPrefix: string;
}

export function BotPinsSelect({
  appearance = 'field',
  fill = false,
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
      fill={fill}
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
  if (profile)
    return (
      <SettingsRowsRow
        label={NEW_BOT_COPY.pins}
        htmlFor={hasProjects ? `${id}-pins` : undefined}
        control={
          hasProjects ? (
            <div className={PROFILE_CONTROL_CLASS}>
              <BotPinsSelect {...props} fill id={`${id}-pins`} />
            </div>
          ) : null
        }
      >
        {hint === null ? null : (
          <div className={PROFILE_MESSAGE_CLASS}>{hint}</div>
        )}
      </SettingsRowsRow>
    );
  return (
    <FormField
      label={NEW_BOT_COPY.pins}
      id={`${id}-pins`}
      description={NEW_BOT_COPY.pinsHelp}
    >
      {hasProjects ? <BotPinsSelect {...props} id={`${id}-pins`} /> : null}
      {hint}
    </FormField>
  );
}
