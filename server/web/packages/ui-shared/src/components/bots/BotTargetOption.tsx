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

export const BOT_TARGET_OPTION_KEY = 'workspace-dropdown:bot';

export interface BotTarget {
  readonly name: string;
  readonly glyph: BotGlyphValue;
  readonly botId?: string;
}

function BotTargetGlyph({
  target,
}: {
  readonly target: BotTarget;
}): JSX.Element {
  return (
    <BotGlyph
      value={target.glyph}
      size="xs"
      {...(target.botId === undefined ? {} : { botId: target.botId })}
    />
  );
}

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

export function BotTargetLabel({
  target,
}: {
  readonly target: BotTarget;
}): JSX.Element {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <BotTargetGlyph target={target} />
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
        <BotTargetGlyph target={target} />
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
