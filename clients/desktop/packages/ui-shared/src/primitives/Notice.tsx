'use client';

import {
  createContext,
  forwardRef,
  isValidElement,
  useContext,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import type { AppErrorCode } from '@canopy/protocol/app-errors';
import {
  CircleCheckIcon,
  CloseMediumIcon,
  InfoIcon,
  WarningIcon,
} from '../icons/AppIcons';
import {
  Button,
  QuietSecondaryButtons,
  buttonClassName,
  isAriaDisabled,
} from './Button';
import { LoadingSpinner } from './LoadingSpinner';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import {
  useNoticeErrorRecording,
  type NoticeErrorChokePoint,
} from './notice-error-recording';
import { ReservedLabel } from './busy-layers';
import type { ComposerNoticeKind } from './composer-notice-order';
import {
  ComposerNoticeStackMembers,
  useComposerNoticeRankContext,
  useComposerNoticeSlot,
  useInsideComposerNoticeStack,
} from './composer-notice-slot';

/**
 * The two tiers of action a notice can offer. `primary` is the single
 * recommended next step (accent fill); `secondary` is every alternative, on
 * the house secondary control surface.
 */
export type NoticeButtonVariant = 'primary' | 'secondary';

/**
 * The capsule size of a notice's actions: `sm` (28px) on banners and in a
 * toast, matching the composer's own capsules; `compact` (28px with the 13px
 * label) on a settings page, matching the page's own buttons.
 */
export type NoticeButtonSize = 'sm' | 'compact';

/** The size the enclosing `Notice` gives its actions; `null` outside one. */
const NoticeButtonSizeContext = createContext<NoticeButtonSize | null>(null);

/**
 * The action size of a region whose buttons all share one, set through
 * `NoticeShapeProvider`'s `actionSize`: a Settings box, where every button
 * has the 13px/18px label. `null` where no region sets one.
 */
const NoticeRegionActionSizeContext = createContext<NoticeButtonSize | null>(
  null,
);

/**
 * Class string for a notice action rendered by something that is not a
 * `<button>` of ours (a shared CTA that takes a class, an anchor): the shared
 * `Button` capsule at its 28px size, so a banner's actions match the
 * composer's own capsules (queued-message Cancel and Save).
 */
export function noticeButtonClassName(
  variant: NoticeButtonVariant = 'secondary',
  className = '',
  size: NoticeButtonSize = 'sm',
): string {
  // The same placement `NoticeButton` gives its `Button`: never wider than
  // its row, the label on one line (a narrow notice moves its buttons under
  // the copy instead). The capsule's own height and inset apply unchanged.
  return buttonClassName({
    variant,
    size,
    className: `max-w-full whitespace-nowrap ${className}`,
  });
}

export interface NoticeButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: NoticeButtonVariant;
  /**
   * Optional leading glyph, spaced from the label by the button itself so
   * peer actions that carry icons (a toast's Copy link and Open) line up.
   */
  icon?: ReactNode;
  /**
   * The work this button started is still running. Only the loader is
   * visible; the capsule keeps the width of its resting label and glyph.
   * No extra room is reserved for the loader or the busy label.
   * The button keeps an accessible name, announces `aria-busy` and stops
   * taking presses until the work finishes.
   */
  busy?: boolean;
  /** Screen-reader label while busy. Defaults to the resting label. */
  busyLabel?: ReactNode;
}

/**
 * The action control inside a `Notice`: the shared `Button` capsule at the
 * size its `Notice` sets for its actions. A toast's actions use `Button`
 * directly at `sm` instead (see the Toasts section of docs/design/feedback.md).
 * Order the alternatives first and the single `primary` last.
 */
export const NoticeButton = forwardRef<HTMLButtonElement, NoticeButtonProps>(
  function NoticeButton(
    {
      variant = 'secondary',
      type = 'button',
      className = '',
      icon,
      busy,
      busyLabel,
      disabled,
      children,
      ...props
    },
    ref,
  ): JSX.Element {
    // Its notice's size; outside a notice (a row's Copy details), the
    // region's; otherwise a banner's.
    const noticeSize = useContext(NoticeButtonSizeContext);
    const regionSize = useContext(NoticeRegionActionSizeContext);
    const size = noticeSize ?? regionSize ?? 'sm';
    const isBusy =
      busy === true ||
      props['aria-busy'] === true ||
      props['aria-busy'] === 'true';
    // Retain the last idle content even when a caller clears an error or
    // changes its label/glyph in the render that starts the request. Sync
    // during idle renders so there is no effect frame with stale sizing.
    const [restingContent, setRestingContent] = useState({
      label: children,
      icon,
    });
    if (
      !isBusy &&
      (restingContent.label !== children || restingContent.icon !== icon)
    ) {
      setRestingContent({ label: children, icon });
    }
    const sizingIcon = isBusy ? restingContent.icon : icon;
    const hasIcon = sizingIcon !== undefined && sizingIcon !== null;
    const glyph = hasIcon ? (
      <span aria-hidden="true" className="inline-flex shrink-0">
        {sizingIcon}
      </span>
    ) : undefined;
    return (
      <Button
        ref={ref}
        type={type}
        variant={variant}
        size={size}
        className={`max-w-full whitespace-nowrap ${className}`}
        {...props}
        disabled={
          (isBusy && !isAriaDisabled(props['aria-disabled'])) || disabled
        }
        aria-busy={isBusy ? true : props['aria-busy']}
        busyAppearance="preserved"
      >
        <span className="relative inline-flex min-w-0 max-w-full">
          <span
            aria-hidden={isBusy ? true : undefined}
            className={`inline-flex min-w-0 max-w-full items-center justify-center gap-1.5 ${isBusy ? 'invisible' : ''}`}
          >
            {glyph}
            {isBusy ? <ReservedLabel label={restingContent.label} /> : children}
          </span>
          {isBusy ? (
            <span className="absolute inset-0 flex items-center justify-center">
              <LoadingSpinner decorative />
              <span className="sr-only">
                {busyLabel ?? restingContent.label}
              </span>
            </span>
          ) : null}
        </span>
      </Button>
    );
  },
);

NoticeButton.displayName = 'NoticeButton';

/**
 * What the notice is telling the user. The intent picks the default glyph
 * and its ink; it never tints the surface or the copy, so every notice reads
 * as one quiet family and the icon carries the meaning.
 */
export type NoticeIntent = 'neutral' | 'attention' | 'destructive' | 'positive';

/**
 * Where the actions sit. `trailing` keeps one or two buttons on the message
 * row, right-aligned, so every notice in a stack puts its buttons in the same
 * place. `below` puts a longer set on its own row, left-aligned with the
 * title and message, so three or more buttons never crowd the copy.
 */
export type NoticeActionsPlacement = 'trailing' | 'below';

/**
 * In a narrow notice (`@container/notice` under 384px) a row of actions
 * under the copy also runs under the dismiss column, which is empty below
 * the close button: 28px plus the 8px gap. A long label such as
 * `Open organizations` then keeps its padding in a 260px sidebar while the
 * row stays lined up with the copy. A negative margin alone frees the space
 * without widening the row, so the row also grows into it and drops the
 * trailing row's `max-w-full` cap.
 */
const NARROW_UNDER_DISMISS =
  '@max-sm/notice:-mr-9 @max-sm/notice:grow @max-sm/notice:max-w-none';

interface NoticeContentProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'title' | 'children'
> {
  readonly ref?: Ref<HTMLDivElement>;
  /**
   * Leading glyph. Omit for the intent's default app icon, pass `null`
   * to render no icon column at all (status lines that need no emphasis).
   */
  icon?: ReactNode;
  /**
   * The state in a few words (`Codex usage limit reached`, `Sending paused`).
   * Rendered in `fg-primary` at the start of the line; the message continues
   * after it in `fg-tertiary`. Every composer notice sets one.
   */
  title?: ReactNode;
  /**
   * The explanation or the choice, as one sentence that follows the title on
   * the same line. Without a title it is the whole notice, in `fg-primary`.
   */
  children: ReactNode;
  /**
   * Supporting line under the message, reserved for post-action feedback
   * that changes nothing (`Couldn't schedule the resume.`). What happens
   * next belongs in the message itself. Rendered quieter than the message.
   */
  detail?: ReactNode;
  /** Total copy-to-detail gap for margin-free supporting content. */
  detailGap?: 'inline';
  /**
   * Announce `detail` when it appears (`role="alert"`), for a static notice
   * (`role="none"`) whose action can fail: the standing copy stays silent and
   * only the failure is read out.
   */
  announceDetail?: boolean;
  /**
   * Trailing content on the message row. Usually recovery actions: use
   * `NoticeButton` and order them so the single recommended action
   * (`variant="primary"`) comes last and therefore sits at the far right,
   * with `secondary` alternatives before it. A plain value or status chip
   * (a live credit balance, a "Broken" tag) may ride here too.
   */
  actions?: ReactNode;
  /** Defaults to `trailing`. Pass `below` when there are three or more actions. */
  actionsPlacement?: NoticeActionsPlacement;
  onDismiss?: () => void;
  /** Accessible name for the dismiss control. Defaults to `Dismiss`. */
  dismissLabel?: string;
  /**
   * Takes the dismiss control's accessible name from this element, over
   * `dismissLabel`, for a name carrying user-authored text: session replay
   * records `aria-label` verbatim, but keeps nothing of a blocked element.
   */
  dismissLabelledBy?: string;
  /** Holds the dismiss control while its request is in flight. */
  dismissDisabled?: boolean;
  dismissTestId?: string;
  /**
   * Live-region role. Defaults to `alert` for `destructive` (a failure the
   * user must know about now) and `status` for everything else. Pass `none`
   * for static prose that is part of the page (a privacy note in a modal, a
   * read-only banner, a transcript block): it then renders no live region and
   * is read in document order instead of being announced on mount.
   */
  role?: 'status' | 'alert' | 'none';
  /** Announce a failure assertively while retaining the notice's visual intent. */
  announcement?: 'assertive';
  /** Announce only the copy when action updates should stay outside the region. */
  liveRegionScope?: 'notice' | 'content';
  /**
   * `composer` matches the composer box: 20px corners, with the controls 12px
   * from the edges so their 8px corners still nest (20 = 8 + 12). Defaults to
   * the surrounding `NoticeShapeProvider`, else `default`. `settings` matches
   * a settings card: 12px corners and a 16px inset, with the controls on that
   * edge like a settings row's control.
   */
  shape?: NoticeShape;
  /**
   * `tray` (default) draws the notice's own quiet surface. `none` draws only
   * the content and controls, for a host primitive that owns the surface
   * around it: a toast card supplies its own floating surface and corners.
   */
  surface?: NoticeSurface;
  /**
   * `inline` (default) runs the title into the message on one line, closed
   * with a full stop. `stacked` puts the title on its own line with the
   * message under it, for a toast, which is read in one glance away from the
   * work it reports.
   */
  titleLayout?: NoticeTitleLayout;
  /**
   * Internal to `ErrorBanner`, which is a destructive notice that reports as
   * its own surface, so one banner stays one record.
   */
  errorRecordingChokePoint?: NoticeErrorChokePoint;
  /**
   * Internal. A boundary's own fallback, whose caught error is already
   * reported, sets this so the crash does not count twice.
   */
  errorRecordingDisabled?: boolean;
  /** Catalog code when the caller knows why this displayed failure occurred. */
  displayErrorCode?: AppErrorCode;
  /**
   * This notice's rank in a composer's one-notice slot
   * (`COMPOSER_NOTICE_ORDER`), over the nearest `ComposerNoticeRank`. Only
   * read inside a `ComposerNoticeStack` under a `ComposerNoticeScope`.
   */
  composerRank?: ComposerNoticeKind;
}

/** Destructive notices name a stable operation in telemetry. */
export type NoticeProps = NoticeContentProps &
  (
    | { intent?: Exclude<NoticeIntent, 'destructive'>; errorSource?: string }
    | { intent?: NoticeIntent; errorSource: string }
    | {
        intent?: NoticeIntent;
        errorSource?: never;
        errorRecordingDisabled: true;
      }
  );

/** Whether a notice's title leads the message's line or sits above it. */
export type NoticeTitleLayout = 'inline' | 'stacked';

/** Who draws the surface behind a notice: the notice itself or its host. */
export type NoticeSurface = 'tray' | 'none';

/**
 * The title is a sentence of its own and ends with a full stop, so the
 * message that follows it on the same line reads as a second sentence rather
 * than a run-on. A title that already ends in punctuation (`Couldn't load
 * skills.` from `ErrorBanner`) keeps its own.
 */
function titleNeedsStop(title: ReactNode): boolean {
  const text = nodeText(title);
  if (text === null) return true;
  return !/[.:!?…]$/.test(text.trimEnd());
}

/**
 * The visible text of a title, flattened through strings, numbers, arrays,
 * fragments, and elements (`<span data-testid>Text</span>`,
 * `<>Can't delete {name} yet.</>`), so the punctuation rule sees what the
 * user sees. `null` when the node holds no text at all.
 */
function nodeText(node: ReactNode): string | null {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return '';
  }
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    const parts = node.map(nodeText);
    return parts.some((part) => part === null) ? null : parts.join('');
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return nodeText(node.props.children);
  }
  return null;
}

const INTENT_ICON_CLASS: Record<NoticeIntent, string> = {
  neutral: 'fg-secondary',
  attention: 'fg-warning',
  destructive: 'fg-destructive',
  positive: 'fg-success',
};

function defaultIcon(intent: NoticeIntent): JSX.Element {
  switch (intent) {
    case 'attention':
    case 'destructive':
      return <WarningIcon size="sm" aria-hidden="true" />;
    case 'positive':
      return <CircleCheckIcon size="sm" aria-hidden="true" />;
    default:
      return <InfoIcon size="sm" aria-hidden="true" />;
  }
}

/**
 * A notice's geometry. `default` is the 16px panel notice; `composer` is the
 * banner stacked on the composer, cornered like the composer box; `toast` is
 * a toast card's roomier content: 16px to the copy on every side and the
 * dismiss control 12px from the corner, under the card's 20px corners;
 * `settings` sits among settings cards and shares their corners and inset, so
 * its glyph and buttons line up with the rows' labels and controls. `menu`
 * is a status line among the rows of a surface that lists rows (a menu, the
 * composer's drawer): the rows' 8px inset, so the glyph sits in their icon
 * column and the copy starts where their labels do, and one line is a row's
 * 32px. Pair it with `surface="none"`: the host is the surface, and a tray's
 * corners cannot nest in it. `row` is a line under a settings row, inside the
 * settings box (Daniil, 2026-11-25): no surface, no inset of its own, the
 * copy in the row subtitle's size (a failure in the destructive ink) and
 * the actions as the quiet text buttons a row's control uses, at the
 * trailing edge. A settings row sets it for the notices under it, so a
 * failed load reads as part of its row and never as a box in a box.
 */
export type NoticeShape =
  | 'default'
  | 'composer'
  | 'toast'
  | 'settings'
  | 'menu'
  | 'row';

const NoticeShapeContext = createContext<NoticeShape>('default');

/**
 * Composer and settings actions use the 13px compact pill. The default and
 * toast actions use the 14px label at 28px.
 */
const ACTION_SIZE_BY_SHAPE: Record<NoticeShape, NoticeButtonSize> = {
  default: 'sm',
  composer: 'compact',
  toast: 'sm',
  settings: 'compact',
  menu: 'compact',
  row: 'compact',
};

/** The tray's fill and edge, shared with `PackageProblemTray`. */
export const NOTICE_TRAY_SURFACE_CLASS =
  'bg-base bg-[linear-gradient(var(--bg-subtle),var(--bg-subtle))] ring-[length:var(--border-hairline)] ring-line-secondary';

/** The tray's corners: the composer box, a toast card, a settings card. */
const TRAY_RADIUS_BY_SHAPE: Record<NoticeShape, string> = {
  default: 'rounded-xl',
  composer: 'rounded-xl',
  toast: 'rounded-2xl',
  settings: 'rounded-lg',
  // A menu row's corner, for the rare menu line that keeps a tray.
  menu: 'rounded-md',
  // Never drawn: a row line has no surface.
  row: 'rounded-lg',
};

/**
 * Sets the shape of every `Notice` inside it that does not pick its own: the
 * composer wraps its banner stack in one, so each banner matches the box.
 */
export function NoticeShapeProvider({
  shape,
  actionSize,
  children,
}: {
  shape: NoticeShape;
  /**
   * The size of the actions of every notice here that takes this region's
   * shape, and of a notice button that stands outside a notice (a row's
   * Copy details), in place of the shape's own. A Settings box sets
   * `compact`, so a notice's actions there have the label every Settings
   * button has. A notice that picks its own shape keeps that shape's size.
   */
  actionSize?: NoticeButtonSize;
  children: ReactNode;
}): JSX.Element {
  const shaped = (
    <NoticeShapeContext.Provider value={shape}>
      {children}
    </NoticeShapeContext.Provider>
  );
  return actionSize === undefined ? (
    shaped
  ) : (
    <NoticeRegionActionSizeContext.Provider value={actionSize}>
      {shaped}
    </NoticeRegionActionSizeContext.Provider>
  );
}

/**
 * The banners above a composer: one stack owns their spacing (DESIGN.md: one
 * spacing owner per group), every notice takes the composer's corners, and
 * it collapses entirely (`empty:hidden`) when none render, so nothing reserves
 * space above the box. Hosts place it inside their composer gutter; the
 * stack owns the transcript's 12px text inset within the host's composer
 * shell gutter.
 */
export function ComposerNoticeStack({
  children,
  'data-testid': testId,
}: {
  children: ReactNode;
  'data-testid'?: string;
}): JSX.Element {
  return (
    <NoticeShapeProvider shape="composer">
      <div
        data-testid={testId}
        data-composer-notice-stack
        className="flex flex-col gap-2 px-3 pb-2 empty:hidden"
      >
        <ComposerNoticeStackMembers>{children}</ComposerNoticeStackMembers>
      </div>
    </NoticeShapeProvider>
  );
}

/**
 * The shared inline notice: the one surface for "something you should know
 * about this work" that sits inside the page flow, above a composer or at the
 * top of a panel, as opposed to a toast (notification stack) or a dialog.
 *
 * Design contract (DESIGN.md "Surfaces, lines, and elevation" and "Color
 * system"):
 *
 * - One surface for every intent, and a quieter one than the work surface it
 *   sits next to: the page's own `bg-base` with the `bg-subtle` wash
 *   composited on top, so the tray is a fixed color wherever it renders
 *   rather than tinting whatever ground is behind it, with a
 *   one-physical-pixel `line-secondary` hairline and no elevation.
 *   The composer keeps its raised tertiary card; the notice reads as
 *   supporting state beneath it, not as a second card competing with it.
 *   Intent is carried by the leading app glyph's ink alone, never by a
 *   tinted fill, a tinted border, or tinted copy.
 * - Two inks, one line. The `title` is the state in a few words, in
 *   `fg-primary` and closed with a full stop; the message follows it on the
 *   same line in `fg-tertiary`
 *   and carries the explanation or the choice. Both sit at the shared
 *   `text-xs` size, and a supporting `detail` line below is `fg-tertiary`
 *   too. A notice with no `title` renders its message in `fg-primary`. No
 *   smaller muted text to fit density.
 * - Rows share a 28px rhythm: the icon column, a single line of copy with
 *   its inset, the `NoticeButton`s, and the dismiss control are all 28px tall,
 *   so a one-line notice with actions is one straight row; on a wrapped
 *   message the glyph stays centred on the first text line, including in
 *   the `composer` shape, and the dismiss control follows the rule below.
 * - Positions are stable across a stack: the dismiss control sits in the
 *   top-right corner, its 28px hit box inset 8px from the top and 8px from
 *   the right (the surface's 12px inset pulled in by 4px), so the corner
 *   reads square. When trailing buttons share the row, the dismiss control
 *   centres on that row with them instead, so a wrapped message never
 *   leaves the cross above the buttons; without a dismiss control the
 *   trailing buttons take that same 8px inset themselves, so a button is
 *   equidistant from the top, bottom, and right edges. The radii nest:
 *   the 16px surface (`rounded-xl`) equals the dismiss box's 8px radius
 *   (`rounded-md`) plus that 8px inset, so the dismiss box follows the
 *   surface's arc instead of cutting across it (actions are the shared
 *   `Button` capsule, as on the composer); change one of
 *   the three together with the others. The `composer` shape (the banners
 *   stacked on the composer) takes the composer box's 20px corners and keeps
 *   its controls at the full 12px inset, so 20 = 8 + 12 nests the same way;
 *   its glyph sits in a 32px column 8px from the edge, centred over the
 *   composer's + button, and its copy starts where the composer's text does. Trailing buttons always end at the
 *   right edge
 *   of the copy area. A notice that cannot be dismissed reserves no empty
 *   column, so its buttons reach the same inset the surface has everywhere
 *   else. The recommended action is always the right-most button.
 * - Every control is a real `<button>` with an accessible name; the dismiss
 *   control is the app's medium cross, not a typed `×`.
 * - `className` is for placement only (margins, width). Surface, inset,
 *   radius, typography, and color are owned here.
 */
export function Notice({
  intent = 'neutral',
  icon,
  title,
  children,
  detail,
  detailGap,
  announceDetail = false,
  actions,
  actionsPlacement = 'trailing',
  onDismiss,
  dismissLabel = 'Dismiss',
  dismissLabelledBy,
  dismissDisabled = false,
  dismissTestId,
  role,
  announcement,
  liveRegionScope = 'notice',
  shape,
  surface = 'tray',
  titleLayout = 'inline',
  errorSource,
  displayErrorCode,
  errorRecordingChokePoint = 'notice',
  errorRecordingDisabled = false,
  composerRank,
  className = '',
  ...rest
}: NoticeProps): JSX.Element | null {
  const contextShape = useContext(NoticeShapeContext);
  // Inside a composer's stack, the notice takes part in its one-notice slot:
  // its own rank, else the nearest `ComposerNoticeRank`, else `unranked`.
  // Outside a stack, or with no scope above, it always shows.
  const insideComposerStack = useInsideComposerNoticeStack();
  const contextRank = useComposerNoticeRankContext();
  const slotKind: ComposerNoticeKind | null = insideComposerStack
    ? (composerRank ?? contextRank ?? 'unranked')
    : null;
  const testId: unknown = Reflect.get(rest, 'data-testid');
  const slotStatus = useComposerNoticeSlot(slotKind, {
    onOutranked: onDismiss,
    ...(typeof testId === 'string' ? { label: testId } : {}),
  });
  const shown = slotStatus === 'shown';
  // The composer banner keeps its controls 12px from the edges (no 4px
  // pull-in) under 20px corners; the default notice pulls them to 8px under
  // 16px corners. Either way control radius + inset = surface radius.
  const resolvedShape = shape ?? contextShape;
  // A notice that takes its region's shape also takes the region's action
  // size, when the region sets one; a notice with its own shape keeps that
  // shape's size.
  const regionActionSize = useContext(NoticeRegionActionSizeContext);
  const actionSize =
    shape === undefined && regionActionSize !== null
      ? regionActionSize
      : ACTION_SIZE_BY_SHAPE[resolvedShape];
  const composerShape = resolvedShape === 'composer';
  // A toast keeps its controls 12px from the edges under 20px corners
  // (20 = 8 + 12) and gives the copy 16px on every side.
  const toastShape = resolvedShape === 'toast';
  // A line under a settings row draws no surface of its own.
  const rowShape = resolvedShape === 'row';
  const drawnSurface = rowShape ? 'none' : surface;
  // Only the default notice pulls its controls 4px in; a settings notice
  // follows the settings card instead, with its controls on the 16px edge
  // like every row's control.
  const pullControlsIn = resolvedShape === 'default';
  // A destructive notice reports itself, except in a toast: the toast store
  // already recorded that event.
  const recordsError =
    intent === 'destructive' && !toastShape && !errorRecordingDisabled;
  const copyRef = useNoticeErrorRecording({
    // A waiting or dropped notice was never displayed.
    enabled: recordsError && shown,
    chokePoint: errorRecordingChokePoint,
    identifier: errorSource,
    textKey: recordsError
      ? [title, children, detail].map(nodeText).join('\u0000')
      : '',
    displayErrorCode,
  });
  // A destructive notice's string children and string detail are usually a
  // caught message, which can quote paths and command output: replay skips
  // them, and the exported error record skips the children. Titles, actions,
  // and component children and details stay recorded.
  const copy =
    intent === 'destructive' && typeof children === 'string' ? (
      <span className={REPLAY_BLOCK_CLASS}>{children}</span>
    ) : (
      children
    );
  if (!shown) return null;
  const detailCopy =
    intent === 'destructive' && typeof detail === 'string' ? (
      <span className={REPLAY_BLOCK_CLASS}>{detail}</span>
    ) : (
      detail
    );
  const resolvedIcon = icon === undefined ? defaultIcon(intent) : icon;
  const resolvedRole =
    role ??
    (announcement === 'assertive' || intent === 'destructive'
      ? 'alert'
      : 'status');
  const live = resolvedRole !== 'none';
  const hasActions = actions !== undefined && actions !== null;
  // A row line with no buttons beside it is plain text: no inset to centre
  // it on a button's height. The glyph and the copy share the inset.
  const lineInset =
    detailGap === 'inline' || !rowShape || hasActions ? 'pt-1.25' : '';
  const trailingActions = hasActions && actionsPlacement === 'trailing';
  const actionNodes = hasActions ? (
    <NoticeButtonSizeContext.Provider value={actionSize}>
      {/* A row line's actions are the quiet text buttons of a row's
          control. */}
      {rowShape ? (
        <QuietSecondaryButtons value>{actions}</QuietSecondaryButtons>
      ) : (
        actions
      )}
    </NoticeButtonSizeContext.Provider>
  ) : null;

  return (
    <div
      {...(live && liveRegionScope === 'notice'
        ? {
            role: resolvedRole,
            'aria-live': resolvedRole === 'alert' ? 'assertive' : 'polite',
          }
        : {})}
      data-notice-intent={intent}
      data-notice-shape={resolvedShape}
      data-composer-notice-kind={slotKind ?? undefined}
      data-notice-surface={drawnSurface}
      className={`flex gap-2 ${
        rowShape
          ? `text-caption ${intent === 'destructive' ? 'fg-destructive' : 'fg-secondary'}`
          : 'text-xs fg-primary'
      } ${
        drawnSurface === 'tray'
          ? `${NOTICE_TRAY_SURFACE_CLASS} ${TRAY_RADIUS_BY_SHAPE[resolvedShape]}`
          : ''
      } ${
        composerShape
          ? // The composer's own geometry: an 8px edge, a 32px glyph column
            // (the + button's width) and 12px to the copy, so the glyph
            // centres over + and the copy starts where the composer's text
            // does; without a glyph the copy still starts there (52px).
            `py-3 pr-3 ${resolvedIcon !== null ? 'pl-2' : 'pl-13'}`
          : toastShape
            ? // 11px plus the copy's 5px line inset puts the text 16px from
              // the top and bottom; the dismiss box adds 1px to sit at 12px.
              'py-2.75 pl-4 pr-3'
            : resolvedShape === 'settings'
              ? // The settings card's inset (SettingsGroup).
                'px-4 py-3'
              : resolvedShape === 'menu'
                ? // A menu row's inset; the 28px glyph line plus 2px above
                  // and below makes one line a row's 32px.
                  'px-2 py-0.5'
                : rowShape
                  ? // The row it sits under owns the inset.
                    ''
                  : 'px-3 py-2'
      } ${trailingActions ? 'items-center' : 'items-start'} ${className}`}
      {...rest}
    >
      <div
        // The container query moves a narrow notice's actions under its
        // copy, and it also hides the copy's width from the notice's parent.
        // A menu sizes to its widest row, so a menu line stays out of it:
        // the menu widens for the copy (up to its cap) instead of wrapping
        // it in the width of the short rows above.
        className={
          resolvedShape === 'menu'
            ? 'flex min-w-0 flex-1 flex-col gap-2'
            : '@container/notice flex min-w-0 flex-1 flex-col gap-2'
        }
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
          <div
            // The copy has a 5px line inset; the glyph follows that inset
            // and centres within one inherited line, even when copy wraps.
            className={`flex min-w-0 flex-1 basis-64 ${
              composerShape
                ? 'items-start gap-3'
                : toastShape
                  ? 'items-start gap-3'
                  : rowShape
                    ? // The glyph in a settings row's 16px mark column and
                      // the copy 16px after it, where the row's title starts.
                      'items-start gap-4'
                    : 'items-start gap-2'
            }`}
          >
            {resolvedIcon !== null && (
              <span
                aria-hidden="true"
                className={`shrink-0 ${lineInset} ${
                  composerShape ? 'w-8' : 'w-4'
                } ${INTENT_ICON_CLASS[intent]}`}
              >
                <span className="flex h-lh items-center justify-center">
                  {resolvedIcon}
                </span>
              </span>
            )}
            <div
              ref={copyRef}
              className={
                detailGap === 'inline'
                  ? 'flex min-w-0 flex-1 flex-col gap-2 py-1.25'
                  : rowShape && !hasActions
                    ? // A row line with no buttons beside it is plain text:
                      // no inset to center it on a button's height.
                      'min-w-0 flex-1'
                    : 'min-w-0 flex-1 py-1.25'
              }
              {...(live && liveRegionScope === 'content'
                ? {
                    role: resolvedRole,
                    'aria-live':
                      resolvedRole === 'alert' ? 'assertive' : 'polite',
                  }
                : {})}
            >
              {title !== undefined && titleLayout === 'stacked' ? (
                // A headline over its explanation: the title on its own line
                // with no added stop, the message under it in `fg-tertiary`.
                // A toast floats away from the work it reports, so its
                // message steps up to `fg-secondary` to stay readable there.
                <div className="text-pretty" data-notice-title-layout="stacked">
                  <div className="font-medium fg-primary">{title}</div>
                  <div
                    className={`mt-0.5 ${toastShape ? 'fg-secondary' : 'fg-tertiary'}`}
                  >
                    {copy}
                  </div>
                </div>
              ) : title !== undefined ? (
                // One paragraph: the short title leads in `fg-primary` and the
                // message follows it on the same line in `fg-tertiary`, so a
                // notice reads as "state, then explanation" and wraps as one
                // block instead of stacking a heading over a subtitle.
                // `text-pretty`: a wrapped notice avoids a short orphan line
                // without the even-split shape `balance` forces on short copy.
                <div className="text-pretty">
                  <span className="font-medium fg-primary">
                    {title}
                    {titleNeedsStop(title) && '.'}
                  </span>{' '}
                  <span className="fg-tertiary">{copy}</span>
                </div>
              ) : (
                <div className="text-pretty">{copy}</div>
              )}
              {detail !== undefined && (
                // 2px of air between the line and its detail, so the detail
                // reads as a second paragraph rather than a wrapped line.
                <div
                  role={announceDetail ? 'alert' : undefined}
                  className={
                    detailGap === 'inline'
                      ? 'text-pretty fg-tertiary empty:hidden'
                      : 'mt-0.5 text-pretty fg-tertiary'
                  }
                >
                  {detailCopy}
                </div>
              )}
            </div>
          </div>
          {/* One element for both placements, so moving the actions between
              them restyles the row instead of remounting the buttons (and
              losing state a stateful action holds). `below` takes a full
              line of the wrapping row, which puts it under the copy. */}
          {hasActions && (
            <div
              data-notice-actions={actionsPlacement}
              className={
                trailingActions
                  ? // Without a dismiss control the buttons are the right
                    // edge: pull them in by the same 4px as the dismiss box
                    // so a button sits 8px from the top, bottom, and right
                    // alike. In a notice narrower than 384px (a sidebar, a
                    // popover) the buttons take their own row under the
                    // copy, lined up with it, as `below` places them.
                    `ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2 @max-sm/notice:ml-0 @max-sm/notice:basis-full @max-sm/notice:justify-start ${
                      resolvedIcon === null
                        ? ''
                        : composerShape
                          ? '@max-sm/notice:pl-11'
                          : toastShape
                            ? '@max-sm/notice:pl-7'
                            : '@max-sm/notice:pl-6'
                    } ${onDismiss ? NARROW_UNDER_DISMISS : pullControlsIn ? '-mr-1' : ''}`
                  : `flex min-w-0 max-w-full basis-full flex-wrap items-center gap-2 ${onDismiss ? NARROW_UNDER_DISMISS : ''} ${
                      resolvedIcon === null
                        ? ''
                        : composerShape
                          ? 'pl-11'
                          : toastShape
                            ? // The copy starts 28px in (16px glyph + 12px
                              // gap); the row starts there too, so the
                              // button's edge lines up with the copy.
                              'pl-7'
                            : 'pl-6'
                    }`
              }
            >
              {actionNodes}
            </div>
          )}
        </div>
      </div>
      {onDismiss && (
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          onClick={onDismiss}
          disabled={dismissDisabled}
          aria-label={dismissLabel}
          aria-labelledby={dismissLabelledBy}
          data-testid={dismissTestId}
          className={toastShape ? 'mt-px' : pullControlsIn ? '-mr-1' : ''}
        >
          <CloseMediumIcon size="sm" aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}
