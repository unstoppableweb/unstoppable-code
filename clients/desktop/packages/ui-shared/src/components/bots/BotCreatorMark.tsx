'use client';

import { useId, type JSX, type MouseEvent } from 'react';
import type { BotGlyph as BotGlyphValue } from '@canopy/protocol/bot-glyph';
import { Button } from '../../primitives/Button';
import { FieldError } from '../../primitives/Field';
import { HoverCard } from '../../primitives/HoverCard';
import { REPLAY_MASK_CLASS } from '../../lib/replay-privacy';
import { BotGlyph } from './BotGlyph';

export interface BotCreatorMarkCopy {
  readonly open: string;
  readonly description: string;
  readonly stopLabel: string;
  readonly stopError: string | null;
}

export interface BotCreatorMarkProps {
  readonly glyph: BotGlyphValue;
  readonly botId?: string;
  readonly name: string;
  readonly copy: BotCreatorMarkCopy;
  readonly onOpen: () => void;
  readonly onStopMonitoring?: () => void;
  readonly stopPending?: boolean;
  readonly testIdSuffix?: string;
}

const testId = (base: string, suffix: string | undefined): string =>
  suffix ? `${base}-${suffix}` : base;

export function BotCreatorMark({
  glyph,
  botId,
  name,
  copy,
  onOpen,
  onStopMonitoring,
  stopPending = false,
  testIdSuffix,
}: BotCreatorMarkProps): JSX.Element {
  const errorId = useId();
  const verbId = useId();
  const nameId = useId();
  const content = (
    <div className="flex flex-col items-start gap-1.5">
      <p
        className={`text-s fg-primary ${REPLAY_MASK_CLASS}`}
        data-testid={testId('bot-creator-mark-description', testIdSuffix)}
      >
        {copy.description}
      </p>
      {copy.stopError && (
        <FieldError id={errorId} announce>
          {copy.stopError}
        </FieldError>
      )}
      {onStopMonitoring && (
        <Button
          variant="secondary"
          size="compact"
          loading={stopPending}
          data-testid={testId('bot-creator-mark-stop', testIdSuffix)}
          onClick={onStopMonitoring}
        >
          {copy.stopLabel}
        </Button>
      )}
    </div>
  );
  return (
    <HoverCard
      content={content}
      interactive={onStopMonitoring !== undefined}
      containEvents
      triggerOpenKeys={['ArrowDown']}
      surfacePadding="card"
      elevation="menu"
      surfaceClassName="w-max max-w-64"
      triggerWrapperClassName="-my-1 inline-flex shrink-0"
      dataTestId={testId('bot-creator-mark-card', testIdSuffix)}
    >
      <Button
        variant="ghost"
        size="compact"
        iconOnly
        aria-label={copy.open}
        aria-labelledby={`${verbId} ${nameId}`}
        data-testid={testId('bot-creator-mark', testIdSuffix)}
        onClick={(event: MouseEvent<HTMLButtonElement>) => {
          event.stopPropagation();
          onOpen();
        }}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <span id={verbId} hidden>
          {copy.open}
        </span>
        <span id={nameId} hidden className={REPLAY_MASK_CLASS}>
          {name}
        </span>
        <span className="inline-flex opacity-60 grayscale transition-opacity group-hover/sidebar-item:opacity-100 group-hover/sidebar-item:grayscale-0 group-focus-within/sidebar-item:opacity-100 group-focus-within/sidebar-item:grayscale-0">
          <BotGlyph
            value={glyph}
            size="xs"
            {...(botId === undefined ? {} : { botId })}
          />
        </span>
      </Button>
    </HoverCard>
  );
}
