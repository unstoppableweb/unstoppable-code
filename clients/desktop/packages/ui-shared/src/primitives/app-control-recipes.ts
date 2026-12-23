import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { cardOpenClassName } from './control-button-shared';
import {
  sidebarNavIconItemClassName,
  sidebarRowClassName,
} from './sidebar-item-classes';

/**
 * The compact item row: no border or fill, the shared list-row hover, and
 * the card's 28px minimum height and small text style. Callers add the
 * display (`flex` or `grid`).
 */
export const COMPACT_ACTIVITY_ITEM_CLASS_NAME =
  'min-h-7 w-full items-center gap-2 rounded-md px-2 py-0.5 text-left text-xs hover:bg-subtle';

/** Existing compound app controls whose geometry belongs to a specific widget. */
export const APP_CONTROL_RECIPES = {
  // The press of a whole card or row; see {@link cardOpenClassName}.
  'card-open': cardOpenClassName,
  'compare-side-select':
    'focus-ring flex items-center gap-3 self-start rounded text-left text-s font-medium fg-primary disabled:cursor-not-allowed disabled:opacity-60',
  'organization-logo-add':
    'flex items-center justify-center rounded-md border-2 border-dashed fg-secondary transition-colors hover:border-line-accent hover:fg-primary disabled:cursor-not-allowed disabled:opacity-50',
  // `recordingHidden` keeps the photo out of session replay.
  'profile-photo-edit': ({ recordingHidden }: { recordingHidden: boolean }) =>
    `group relative rounded-full disabled:cursor-not-allowed ${recordingHidden ? REPLAY_BLOCK_CLASS : ''}`,
  'sidebar-context-picker-top':
    'focus-ring flex h-8 w-full min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-row py-0 pl-1 pr-2 text-left text-m font-bold fg-primary hover:bg-subtle focus-visible:bg-subtle aria-expanded:bg-subtle aria-[current=page]:bg-muted disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:min-h-11',
  'summary-preview-open': 'focus-ring flex w-full flex-col gap-2 text-left',
  'transcript-file-open':
    'focus-ring inline-block align-middle rounded-sm fg-info disabled:cursor-progress',
  // The sidebar's icon-only strip.
  'sidebar-icon': ({ selected = false }: { selected?: boolean }) =>
    sidebarNavIconItemClassName(selected),
  // The sidebar's row; see {@link sidebarRowClassName}.
  'sidebar-nav': sidebarRowClassName,
} as const;
