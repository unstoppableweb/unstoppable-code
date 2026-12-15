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
  TextInput,
} from '@canopy/ui-shared/components';
import { NEW_BOT_COPY, NEW_BOT_FIELD_ERRORS } from './bots-copy';

/** A project a Bot can be pinned to. */
export interface BotIdentityProject {
  readonly id: string;
  readonly name: string;
}

type NameError = 'required' | 'too_long' | 'taken' | null;
type DescriptionError = 'too_long' | 'one_line' | null;

export interface BotIdentityFieldsProps {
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
  /** Projects the person can pin the Bot to; none hides the field. */
  readonly projects: readonly BotIdentityProject[];
  /** `new-bot` or `bot-settings`: the fields' test ids start with it. */
  readonly testIdPrefix: string;
  readonly nameRef?: Ref<HTMLInputElement>;
  /** Rendered between the name and the description (New Bot's template). */
  readonly afterName?: ReactNode;
  /**
   * Places the description and pinned projects, for a form that tucks them
   * away (Migrate into a Bot's More options, CAN-9530). Unset, they follow
   * the name.
   */
  readonly renderDetails?: (details: ReactNode) => ReactNode;
  /** The host's avatar generation (CAN-9946); absent, no Generate tab. */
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

/**
 * A Bot's avatar (the glyph picker), name, description and pinned projects,
 * the same in New Bot and Bot settings (BOTS-26).
 */
export function BotIdentityFields({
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
  testIdPrefix: prefix,
  nameRef,
  afterName,
  renderDetails,
  generateAvatar,
}: BotIdentityFieldsProps): JSX.Element {
  const id = useId();
  const nameText = nameMessage(nameError);
  const descriptionText = descriptionMessage(descriptionError);
  return (
    <>
      <div className="flex items-end gap-3">
        <BotGlyphControl
          value={glyph}
          onChange={onGlyphChange}
          disabled={disabled}
          generateAvatar={generateAvatar}
        />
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
              density="settings"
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
          id={id}
          prefix={prefix}
          description={description}
          descriptionText={descriptionText}
          pins={pins}
          projects={projects}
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

/** The description and pinned projects. */
function BotIdentityDetails({
  id,
  prefix,
  description,
  descriptionText,
  pins,
  projects,
  disabled,
  onDescriptionChange,
  onPinsChange,
}: {
  readonly id: string;
  readonly prefix: string;
  readonly description: string;
  readonly descriptionText: string | null;
  readonly pins: readonly string[];
  readonly projects: readonly BotIdentityProject[];
  readonly disabled: boolean;
  readonly onDescriptionChange: (description: string) => void;
  readonly onPinsChange: (pins: readonly string[]) => void;
}): JSX.Element {
  return (
    <>
      <FormField
        label={NEW_BOT_COPY.description}
        id={`${id}-description`}
        description={NEW_BOT_COPY.descriptionHelp}
        errorId={`${id}-description-error`}
        error={
          descriptionText === null ? null : (
            <span data-testid={`${prefix}-description-error`}>
              {descriptionText}
            </span>
          )
        }
      >
        <TextInput
          id={`${id}-description`}
          density="settings"
          value={description}
          placeholder={NEW_BOT_COPY.descriptionPlaceholder}
          maxLength={BOT_DESCRIPTION_MAX_LENGTH}
          disabled={disabled}
          onChange={(event): void => onDescriptionChange(event.target.value)}
          aria-describedby={
            descriptionText === null ? undefined : `${id}-description-error`
          }
          aria-invalid={descriptionText === null ? undefined : true}
          data-testid={`${prefix}-description`}
          autoComplete="off"
        />
      </FormField>
      {projects.length > 0 && (
        <FormField
          label={NEW_BOT_COPY.pins}
          id={`${id}-pins`}
          description={NEW_BOT_COPY.pinsHelp}
        >
          <SettingsMultiSelect
            aria-label={NEW_BOT_COPY.pins}
            options={projects.map((project, index) => ({
              value: project.id,
              label: project.name,
              testId: `${prefix}-pin-${index}`,
            }))}
            values={pins}
            onValuesChange={onPinsChange}
            summary={NEW_BOT_COPY.pinsSummary}
            disabled={disabled}
            data-testid={`${prefix}-pins`}
          />
        </FormField>
      )}
    </>
  );
}
