'use client';

import type { JSX } from 'react';
import { FolderIcon } from '../../icons/AppIcons';
import { REPLAY_MASK_CLASS } from '../../lib/replay-privacy';
import { Chip } from '../../primitives/Chip';

interface BotContextProjectChipProps {
  /** The project's name, as the person saved it. */
  readonly name: string;
  readonly onRemove: () => void;
}

/**
 * The removable project chip in a Bot's composer (02-product-and-ux.md ›
 * Bot workspace, P2): the project goes with the next message as hidden
 * context, and removing the chip sends it without one.
 */
export function BotContextProjectChip({
  name,
  onRemove,
}: BotContextProjectChipProps): JSX.Element {
  return (
    <Chip
      icon={FolderIcon}
      onRemove={onRemove}
      // The name is the person's own project title, so the remove button
      // does not repeat it in an attribute session replay records.
      removeLabel="Remove project context"
      removeTestId="bot-context-project-chip-remove"
      className="max-w-full"
    >
      <span className={`truncate ${REPLAY_MASK_CLASS}`}>{name}</span>
    </Chip>
  );
}
