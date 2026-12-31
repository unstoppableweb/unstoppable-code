'use client';

import { useId, type JSX, type MouseEvent } from 'react';
import type { BotGlyph as BotGlyphValue } from '@canopy/protocol/bot-glyph';
import { Button } from '../../primitives/Button';
import { FieldError } from '../../primitives/Field';
import { HoverCard } from '../../primitives/HoverCard';
import { REPLAY_MASK_CLASS } from '../../lib/replay-privacy';
import { BotGlyph } from './BotGlyph';

/** Strings a host supplies; the mark has no copy of its own. */
export interface BotCreatorMarkCopy {
  /** The verb before the Bot's name in the glyph button's accessible name. */
  readonly open: string;
  /**
   * The hover card's sentence, with or without monitoring. It names the Bot,
   * so session replay masks it.
   */
  readonly description: string;
  readonly stopLabel: string;
  /** Shown in the card when the last Stop monitoring failed. */
  readonly stopError: string | null;
}

export interface BotCreatorMarkProps {
  readonly glyph: BotGlyphValue;
  /** The Bot's name: user-defined, so masked in session replay. */
  readonly name: string;
  readonly copy: BotCreatorMarkCopy;
  /** Opens the Bot; the row still opens the work item. */
  readonly onOpen: () => void;
  /** Present only while the Bot monitors the item and the host can stop it. */
  readonly onStopMonitoring?: () => void;
  readonly stopPending?: boolean;
  readonly testIdSuffix?: string;
}

const testId = (base: string, suffix: string | undefined): string =>
  suffix ? `${base}-${suffix}` : base;

/**
 * The creator mark on a row a Bot created (BOTS-21): the Bot's glyph in the
 * row's title line, its own ghost button, muted at rest and in full color
 * while the row is hovered or focused. Its hover card names the Bot and
 * whether the Bot still monitors the item, with Stop monitoring while it
 * does. Pure display: the host resolves the Bot, the state and the actions.
 * The Bot's name never sits in a recorded attribute: the button takes its
 * accessible name from masked text through `aria-labelledby`.
 */
export function BotCreatorMark({
  glyph,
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
      // Enter and Space open the Bot; ArrowDown reaches Stop monitoring.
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
          // The row opens the work item; the mark opens the Bot.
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
        {/* Muted at rest, in full color while the row is hovered or focused. */}
        <span className="inline-flex opacity-60 grayscale transition-opacity group-hover/sidebar-item:opacity-100 group-hover/sidebar-item:grayscale-0 group-focus-within/sidebar-item:opacity-100 group-focus-within/sidebar-item:grayscale-0">
          <BotGlyph value={glyph} size="xs" />
        </span>
      </Button>
    </HoverCard>
  );
}
