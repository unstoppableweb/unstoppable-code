'use client';
import { useId, useRef, useState, type JSX } from 'react';
import type { BotGlyph as BotGlyphValue } from '@canopy/protocol/bot-glyph';
import { PencilIcon } from '../../icons/AppIcons';
import {
  Button,
  buttonClassName,
  ControlButton,
} from '../../primitives/Button';
import { Popover } from '../../primitives/Popover';
import { Tooltip } from '../../primitives/Tooltip';
import {
  BotAvatarGenerate,
  type BotAvatarGenerator,
} from './BotAvatarGenerate';
import { BotGlyph } from './BotGlyph';
import { BotGlyphPicker, type BotGlyphPickerTab } from './BotGlyphPicker';
import { BotImageUpload } from './BotImageUpload';

const INITIAL_TAB: Record<BotGlyphValue['kind'], BotGlyphPickerTab> = {
  default: 'bot',
  icon: 'bot',
  emoji: 'emoji',
  image: 'upload',
};

export interface BotGlyphControlProps {
  readonly value: BotGlyphValue;
  readonly size?: 'md' | 'lg';
  readonly onChange: (value: BotGlyphValue) => void;
  readonly recentEmojis?: readonly string[];
  readonly disabled?: boolean;
  readonly generateAvatar?: BotAvatarGenerator;
}

export function BotGlyphControl({
  value,
  size = 'md',
  onChange,
  recentEmojis,
  disabled = false,
  generateAvatar,
}: BotGlyphControlProps): JSX.Element {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const id = useId();
  const applyImage = (glyph: BotGlyphValue): void => {
    onChange(glyph);
    setOpen(false);
  };
  const trigger = {
    ref: anchorRef,
    'aria-label': 'Edit avatar',
    'aria-haspopup': 'dialog',
    'aria-expanded': open,
    'aria-controls': open ? id : undefined,
    'data-canopy-escape-boundary': open || undefined,
    disabled,
    onClick: (): void => setOpen(!open),
  } as const;
  return (
    <>
      <Tooltip label="Edit avatar" suppressed={open}>
        {size === 'lg' ? (
          <ControlButton
            {...trigger}
            presentation="profile-photo-edit"
            appearance={{ recordingHidden: value.kind === 'image' }}
          >
            <BotGlyph value={value} size={size} />
            <span
              aria-hidden="true"
              className={buttonClassName({
                variant: 'secondary',
                size: '2xs',
                iconOnly: true,
                iconShape: 'avatar',
                touchArea: 'contained',
                className: 'absolute -right-4 -bottom-2.5',
              })}
            >
              <PencilIcon size="xs" />
            </span>
          </ControlButton>
        ) : (
          <Button
            {...trigger}
            className="group/bot-glyph"
            variant="ghost"
            size="lg"
            iconOnly
          >
            <span className="group/bot-glyph relative inline-flex">
              <BotGlyph value={value} size="md" />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 inline-flex items-center justify-center rounded-lg bg-overlay-scrim fg-emphasis opacity-0 group-hover/bot-glyph:opacity-100 group-focus-within/bot-glyph:opacity-100"
              >
                <PencilIcon size="md" />
              </span>
            </span>
          </Button>
        )}
      </Tooltip>
      <Popover
        id={id}
        open={open && !disabled}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        returnFocusRef={anchorRef}
        aria-label="Edit avatar"
        placement={size === 'lg' ? 'bottom-center' : 'bottom-left'}
        gap={size === 'lg' ? 14 : undefined}
        width="content"
        inset="flush"
      >
        <div data-canopy-escape-boundary="true">
          <BotGlyphPicker
            value={value}
            onChange={onChange}
            recentEmojis={recentEmojis}
            initialTab={INITIAL_TAB[value.kind]}
            disabled={disabled}
            extraPanels={{
              ...(generateAvatar === undefined
                ? {}
                : {
                    generate: (
                      <BotAvatarGenerate
                        generate={generateAvatar}
                        onUse={applyImage}
                        disabled={disabled}
                      />
                    ),
                  }),
              upload: <BotImageUpload disabled={disabled} onUse={applyImage} />,
            }}
          />
        </div>
      </Popover>
    </>
  );
}
