import { CardStackIcon } from '@canopy/ui-shared/icons/AppIcons';
import type { ComposerMenuItem } from './ComposerMenu';

export interface ComposerStashMenuOptions {
  content: 'draft' | 'empty' | 'other';
  stashedCount: number;
  shortcut: string | null;
  onStash: () => void;
  onRestore: () => void;
  dataTestId: string;
}

export function buildStashMenuItem({
  content,
  stashedCount,
  shortcut,
  onStash,
  onRestore,
  dataTestId,
}: ComposerStashMenuOptions): ComposerMenuItem | null {
  const row = {
    icon: <CardStackIcon size="sm" />,
    dataTestId,
    keepsDraft: true,
    ...(shortcut === null ? {} : { shortcut }),
  };
  if (content === 'draft')
    return {
      ...row,
      id: 'stash-draft',
      label: 'Stash draft',
      description: 'Set it aside for later',
      onSelect: onStash,
    };
  if (content === 'other' || stashedCount === 0) return null;
  return {
    ...row,
    id: 'restore-stashed-draft',
    label: 'Restore stashed draft',
    onSelect: onRestore,
    ...(stashedCount === 1
      ? { description: 'Put it back in the composer' }
      : {
          description: `Choose from ${stashedCount}`,
          popupRole: 'menu' as const,
        }),
  };
}
