'use client';
import { useMemo, useRef, useState, type JSX, type Ref } from 'react';
import type { BotImageGlyph } from '@canopy/protocol/bot-glyph';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import { Button } from '../../primitives/Button';
import { TextInput } from '../../primitives/Field';
import { Fieldset } from '../../primitives/Fieldset';
import { FORM_FIELD_LABEL_CLASS, FormField } from '../../primitives/FormField';
import { Popover } from '../../primitives/Popover';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import type { BotColorTheme } from '../../lib/bot-colors';
import {
  BotAvatarGenerate,
  type BotAvatarGenerator,
} from '../bots/BotAvatarGenerate';
import { botTileAvatarSvg } from '../bots/bot-tile-avatar';

export const ONBOARDING_BOT_IDENTITY_LABELS = {
  shuffle: 'Shuffle',
  describe: 'Describe one',
} as const;

export interface OnboardingBotIdentityProps {
  readonly rootRef: Ref<HTMLDivElement>;
  readonly theme: BotColorTheme | null;
  readonly name: string;
  readonly onNameChange: (name: string) => void;
  readonly nameMaxLength: number;
  readonly error: string | null;
  readonly suggestions: readonly string[];
  readonly tileSeeds: readonly string[];
  readonly selectedTile: number | null;
  readonly onSelectTile: (index: number) => void;
  readonly onShuffle: () => void;
  readonly generateAvatar?: BotAvatarGenerator;
  readonly onUseGenerated: (glyph: BotImageGlyph) => void;
  readonly disabled?: boolean;
  readonly namePlaceholder?: string;
}

function tileSource(seed: string, theme: BotColorTheme): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(botTileAvatarSvg(seed, theme))}`;
}

export function OnboardingBotIdentity({
  rootRef,
  theme,
  name,
  onNameChange,
  nameMaxLength,
  error,
  suggestions,
  tileSeeds,
  selectedTile,
  onSelectTile,
  onShuffle,
  generateAvatar,
  onUseGenerated,
  disabled = false,
  namePlaceholder = ORCHESTRATOR_LABEL,
}: OnboardingBotIdentityProps): JSX.Element {
  const describeRef = useRef<HTMLButtonElement>(null);
  const [describing, setDescribing] = useState(false);
  const sources = useMemo(
    () =>
      theme === null ? null : tileSeeds.map((seed) => tileSource(seed, theme)),
    [theme, tileSeeds],
  );
  const trimmed = name.trim();
  return (
    <div
      ref={rootRef}
      className="flex flex-col gap-6"
      data-testid="onboarding-bot-identity"
    >
      <div className="flex flex-col gap-3">
        <FormField label="Name" error={error} announce>
          {(control) => (
            <TextInput
              {...control}
              value={name}
              placeholder={namePlaceholder}
              maxLength={nameMaxLength}
              disabled={disabled}
              onChange={(event): void => onNameChange(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              data-testid="onboarding-bot-name"
            />
          )}
        </FormField>
        <div
          role="group"
          aria-label="Name suggestions"
          className="flex flex-wrap gap-2"
        >
          {suggestions.map((suggestion) => (
            <Button
              key={suggestion}
              variant="secondary"
              size="compact"
              aria-pressed={trimmed === suggestion}
              pressedHover
              disabled={disabled}
              onClick={(): void => onNameChange(suggestion)}
              data-testid="onboarding-bot-name-suggestion"
            >
              {suggestion}
            </Button>
          ))}
        </div>
      </div>
      <Fieldset
        legend={<span className={FORM_FIELD_LABEL_CLASS}>Avatar</span>}
        gap="control"
        disabled={disabled}
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-1">
            {tileSeeds.map((_seed, index) => (
              <Button
                key={index}
                variant="ghost"
                size="lg"
                iconOnly
                aria-label={`Tile avatar ${String(index + 1)}`}
                aria-pressed={selectedTile === index}
                onClick={(): void => onSelectTile(index)}
                data-testid="onboarding-bot-tile"
                data-seed-index={index}
              >
                <span className="inline-flex size-7 overflow-hidden rounded-full bg-muted">
                  {sources !== null && sources[index] !== undefined ? (
                    <img
                      src={sources[index]}
                      alt=""
                      draggable={false}
                      className={`size-full ${REPLAY_BLOCK_CLASS}`}
                    />
                  ) : null}
                </span>
              </Button>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              size="compact"
              onClick={onShuffle}
              data-testid="onboarding-bot-shuffle"
            >
              {ONBOARDING_BOT_IDENTITY_LABELS.shuffle}
            </Button>
            {generateAvatar !== undefined && (
              <>
                <Button
                  ref={describeRef}
                  variant="secondary"
                  size="compact"
                  aria-haspopup="dialog"
                  aria-expanded={describing}
                  onClick={(): void => setDescribing(!describing)}
                  data-testid="onboarding-bot-describe"
                >
                  {ONBOARDING_BOT_IDENTITY_LABELS.describe}
                </Button>
                <Popover
                  open={describing && !disabled}
                  onOpenChange={setDescribing}
                  anchorRef={describeRef}
                  returnFocusRef={describeRef}
                  aria-label="Describe an avatar"
                  width="lg"
                >
                  <div data-canopy-escape-boundary="true">
                    <BotAvatarGenerate
                      generate={generateAvatar}
                      onUse={(glyph): void => {
                        onUseGenerated(glyph);
                        setDescribing(false);
                      }}
                      disabled={disabled}
                    />
                  </div>
                </Popover>
              </>
            )}
          </div>
        </div>
      </Fieldset>
    </div>
  );
}
