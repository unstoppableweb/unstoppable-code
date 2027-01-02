'use client';
import { useId, useRef, useState, type JSX } from 'react';
import type { BotGlyph as BotGlyphValue } from '@canopy/protocol/bot-glyph';
import { PencilIcon } from '../../icons/AppIcons';
import { Button, buttonClassName } from '../../primitives/Button';
import { Popover } from '../../primitives/Popover';
import { Tooltip } from '../../primitives/Tooltip';
import type { BotAvatarGenerator } from './BotAvatarGenerate';
import { BotGlyph } from './BotGlyph';
import { BotGlyphPicker } from './BotGlyphPicker';

export interface BotGlyphControlProps {
  readonly value: BotGlyphValue;
  readonly botId?: string;
  readonly onChange: (value: BotGlyphValue) => void;
  readonly recentEmojis?: readonly string[];
  readonly generateAvatar?: BotAvatarGenerator;
  readonly disabled?: boolean;
}

export function BotGlyphControl({
  value,
  botId,
  onChange,
  recentEmojis,
  generateAvatar,
  disabled = false,
}: BotGlyphControlProps): JSX.Element {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const id = useId();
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
        <Button
          {...trigger}
          variant="ghost"
          size="lg"
          iconOnly
          iconShape="avatar"
        >
          <span className="relative inline-flex">
            <BotGlyph value={value} botId={botId} size="md" />
            <span
              aria-hidden="true"
              className={buttonClassName({
                variant: 'secondary',
                size: '2xs',
                iconOnly: true,
                iconShape: 'avatar',
                touchArea: 'contained',
                className: 'absolute -right-2 -bottom-1',
              })}
            >
              <PencilIcon size="xs" />
            </span>
          </span>
        </Button>
      </Tooltip>
      <Popover
        id={id}
        open={open && !disabled}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        returnFocusRef={anchorRef}
        aria-label="Edit avatar"
        placement="bottom-left"
        width="content"
        inset="flush"
      >
        <div data-canopy-escape-boundary="true">
          <BotGlyphPicker
            value={value}
            botId={botId}
            onChange={(next): void => {
              onChange(next);
              if (next.kind === 'image') setOpen(false);
            }}
            generateAvatar={generateAvatar}
            recentEmojis={recentEmojis}
            disabled={disabled}
          />
        </div>
      </Popover>
    </>
  );
}
