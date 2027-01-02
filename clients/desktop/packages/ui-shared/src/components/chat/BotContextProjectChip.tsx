'use client';

import type { JSX } from 'react';
import { FolderIcon } from '../../icons/AppIcons';
import { REPLAY_MASK_CLASS } from '../../lib/replay-privacy';
import { Chip } from '../../primitives/Chip';

interface BotContextProjectChipProps {
  readonly name: string;
  readonly onRemove: () => void;
}

export function BotContextProjectChip({
  name,
  onRemove,
}: BotContextProjectChipProps): JSX.Element {
  return (
    <Chip
      icon={FolderIcon}
      onRemove={onRemove}
      removeLabel="Remove project context"
      removeTestId="bot-context-project-chip-remove"
      className="max-w-full"
    >
      <span className={`truncate ${REPLAY_MASK_CLASS}`}>{name}</span>
    </Chip>
  );
}
