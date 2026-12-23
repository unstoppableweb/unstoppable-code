import {
  SIDEBAR_STATUS_HOVER_WASH_CLASSNAME,
  SIDEBAR_STATUS_SURFACE_CLASSNAME,
} from '../lib/sidebar-status-surface';

/** Shared nested row geometry inside the 16px turn summary's 4px content inset. */
export const TURN_FILE_ROW_CLASS_NAME =
  'flex min-h-8 w-full min-w-0 items-center gap-3 rounded-row px-2 text-s transition-colors hover:bg-subtle pointer-coarse:min-h-11';

/**
 * Shared chrome for the badges pinned to a chat bubble's corners — the
 * leading voice indicator on a user message and the remaining raw-button
 * badges. The copy/revert/edit/clear actions on user, queued and delivery
 * bubbles are the 28px secondary icon `Button`, which carries the same round
 * quaternary surface, elevation and hairline ring.
 *
 * Kept in one place so the passive indicator and the interactive actions
 * cannot drift apart in shape, surface, or elevation. Size is applied
 * separately: the passive indicator is a compact dot, while the action
 * buttons stay large enough for a comfortable pointer target. The badges
 * overlap a bubble on the same quaternary surface, so they carry the house
 * hairline ring (`ring-[length:var(--border-hairline)] ring-line-secondary`, as on the send button
 * and Open dropdown) to stay legible against it in dark mode.
 */
export const BUBBLE_BADGE_CHROME =
  'flex items-center justify-center rounded-full bg-quaternary fg-secondary shadow-sm ring-[length:var(--border-hairline)] ring-line-secondary';

const WORKFLOW_TRIGGER_APPEARANCE = {
  dispatch: 'bg-accent-subtle fg-accent-strong',
  plan_ready: 'bg-warning-subtle fg-warning-strong',
  task_ready: 'bg-info-subtle fg-info',
  workflow: 'bg-success-subtle fg-success-strong',
} as const;

const SIDEBAR_BANNER_APPEARANCE = {
  status: `${SIDEBAR_STATUS_SURFACE_CLASSNAME} ${SIDEBAR_STATUS_HOVER_WASH_CLASSNAME}`,
  development: 'bg-warning-subtle fg-primary shadow-md',
  plain: '',
} as const;

const CALENDAR_EVENT_LAYOUT = {
  month:
    'flex w-full items-center gap-1 overflow-hidden rounded border px-1 py-0.5 text-left text-3xs leading-none transition-colors',
  timeline:
    'flex h-full w-full items-center gap-1 overflow-hidden rounded border px-1 text-left text-3xs leading-tight transition-colors',
  'timeline-tall':
    'flex h-full w-full flex-col gap-1 overflow-hidden rounded border px-1 py-0.5 text-left text-3xs leading-tight transition-colors',
} as const;

const CALENDAR_EVENT_APPEARANCE = {
  success: 'border-line-positive/50 bg-success-subtle fg-success-strong',
  failure:
    'border-line-destructive bg-destructive-subtle fg-destructive-strong',
  running: 'border-fg-info/50 bg-info-subtle fg-info',
  missed: 'bg-warning-subtle fg-warning-strong',
  neutral: 'bg-fg-primary/[0.06] fg-secondary',
  scheduled: 'border-fg-info/40 bg-info-subtle fg-info',
  paused: 'border-fg-info/40 bg-info-subtle fg-info border-dashed opacity-50',
} as const;

/** Paint and geometry for host-specific compound controls. */
export const DESKTOP_CONTROL_RECIPES = {
  // A file or folder in a tree: 26px, or 44px on touch. `width` is `content` in
  // a tree that scrolls sideways, so a long name keeps its own width.
  'diff-file': ({
    width,
    selected = false,
    tone = 'primary',
  }: {
    width: 'content' | 'fill';
    selected?: boolean;
    tone?: 'primary' | 'secondary';
  }) =>
    `focus-ring focus-ring-inset flex ${width === 'fill' ? 'w-full min-w-0' : 'w-max min-w-full'} items-center gap-1.5 rounded-md px-2 py-1 pointer-coarse:min-h-11 text-left text-xs transition-colors ${
      selected
        ? 'bg-accent-subtle fg-primary'
        : `${tone === 'primary' ? 'fg-primary/80' : 'fg-secondary'} hover:bg-fg-primary/[0.06]`
    }`,
  'calendar-event': ({
    layout,
    tone,
    selected,
    interactive,
  }: {
    layout: keyof typeof CALENDAR_EVENT_LAYOUT;
    tone: keyof typeof CALENDAR_EVENT_APPEARANCE;
    selected: boolean;
    interactive: boolean;
  }) =>
    `${CALENDAR_EVENT_LAYOUT[layout]} ${CALENDAR_EVENT_APPEARANCE[tone]} ${selected ? 'ring-2 ring-line-selected ring-offset-1 ring-offset-base' : ''} ${interactive ? (tone === 'paused' ? 'hover:opacity-40' : 'hover:opacity-90') : ''}`,
  'attachment-remove': `${BUBBLE_BADGE_CHROME} absolute -right-1.5 -top-1.5 z-10 h-5 w-5 opacity-0 transition-opacity hover:fg-primary focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100`,
  'editor-selection-confirmation':
    'flex items-center gap-1.5 rounded-md bg-card px-2 py-1 text-2xs font-medium fg-success shadow-md transition-colors hover:bg-accent-subtle',
  'workflow-scope-info': 'focus-ring inline-flex rounded-sm',
  'workflow-trigger-info': (
    trigger: keyof typeof WORKFLOW_TRIGGER_APPEARANCE,
  ) =>
    `focus-ring shrink-0 inline-flex items-center justify-center w-5 h-5 rounded ${WORKFLOW_TRIGGER_APPEARANCE[trigger]}`,
  'diagram-job':
    'nodrag flex shrink-0 items-center gap-2 px-3 text-left transition-colors hover:bg-fg-primary/[0.04]',
  'diagram-step': (selected: boolean) =>
    `nodrag flex shrink-0 items-center gap-2 rounded border px-2 text-left transition-colors ${selected ? 'border-line-accent bg-accent-subtle' : 'bg-fg-primary/[0.03] hover:bg-fg-primary/[0.07]'}`,
  // The one drag handle: 20px with the grab hand. `icon` is an item's own icon
  // that also drags its row; `grip` is the dotted mark, which starts a drag on
  // touch at once and keeps a 28px target.
  'workspace-drag-handle': ({ mark }: { mark: 'icon' | 'grip' }) =>
    `focus-ring relative inline-flex h-5 w-5 shrink-0 cursor-grab items-center justify-center rounded-full active:cursor-grabbing ${
      mark === 'grip'
        ? "touch-none fg-secondary hover:fg-primary before:absolute before:-inset-1 before:content-['']"
        : ''
    }`,
  'sidebar-banner-primary':
    'focus-ring flex h-full w-full min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-row text-left',
  'sidebar-banner-action': ({
    tall,
    surface,
  }: {
    tall: boolean;
    surface: keyof typeof SIDEBAR_BANNER_APPEARANCE;
  }) =>
    `${tall ? 'h-8' : 'h-7'} flex w-full items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-row py-0 pl-1 pr-2 text-xs font-normal focus-ring text-left ${SIDEBAR_BANNER_APPEARANCE[surface]}`,
} as const;
