'use client';

import type { JSX } from 'react';
import type { BotGlyph as BotGlyphValue } from '@canopy/protocol/bot-glyph';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
import {
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionLabel,
  PickerOptionLeading,
  type PickerOptionProps,
} from '../../primitives/PickerParts';
import { REPLAY_MASK_CLASS } from '../../lib/replay-privacy';
import { BotGlyph } from './BotGlyph';

/** Reserved independently of real workspace ids on every picker host. */
export const BOT_TARGET_OPTION_KEY = 'workspace-dropdown:bot';

/** The Bot a composer can send to, as its row and trigger show it. */
export interface BotTarget {
  readonly name: string;
  readonly glyph: BotGlyphValue;
}

/**
 * The Bot's name as text. A name the person gave it is their text, so
 * session replay masks it; the default name is product copy.
 */
function BotTargetName({ name }: { readonly name: string }): JSX.Element {
  return (
    <span
      className={
        name === ORCHESTRATOR_LABEL
          ? 'truncate'
          : `${REPLAY_MASK_CLASS} truncate`
      }
    >
      {name}
    </span>
  );
}

/**
 * The Bot's avatar and name, for a target control's trigger while the Bot
 * is the chosen target.
 */
export function BotTargetLabel({
  target,
}: {
  readonly target: BotTarget;
}): JSX.Element {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <BotGlyph value={target.glyph} size="xs" />
      <span className="flex min-w-0 fg-primary">
        <BotTargetName name={target.name} />
      </span>
    </span>
  );
}

export interface BotTargetOptionProps extends Omit<
  PickerOptionProps,
  'children'
> {
  readonly target: BotTarget;
}

/**
 * The Bot as a destination row in a composer's target control (CAN-10441),
 * listed ahead of Chats and projects. Display only: the host owns what
 * choosing it selects and how a send reaches the Bot.
 */
export function BotTargetOption({
  target,
  selected = false,
  ...props
}: BotTargetOptionProps): JSX.Element {
  return (
    <PickerOption
      {...props}
      role="option"
      selected={selected}
      aria-selected={selected}
    >
      <PickerOptionLeading tone="primary">
        <BotGlyph value={target.glyph} size="xs" />
      </PickerOptionLeading>
      <PickerOptionContent>
        <PickerOptionLabel>
          <BotTargetName name={target.name} />
        </PickerOptionLabel>
      </PickerOptionContent>
      <PickerOptionCheck selected={selected} />
    </PickerOption>
  );
}
