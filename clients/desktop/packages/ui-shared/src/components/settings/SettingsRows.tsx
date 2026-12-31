'use client';

import {
  SPACE_ROLE_GAP_CLASS,
  Stack,
  type SpaceRole,
} from '../../primitives/Stack';
import {
  useEffect,
  useId,
  useRef,
  type JSX,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { QuietSecondaryButtons } from '../../primitives/Button';
import { Heading } from '../../primitives/Heading';
import { NoticeShapeProvider } from '../../primitives/Notice';
import { ErrorBannerShapeProvider } from '../../primitives/StatusBlocks';
import { SETTINGS_GROUP_CLASS } from './SettingsCard';
import { SettingsRowDescriptionContext } from '../../primitives/SettingsRowDescription';

export { useSettingsRowDescriptionId } from '../../primitives/SettingsRowDescription';

/**
 * The Settings row kit, the one copy desktop and web render: a section is a
 * text-only heading over one grouped box, and each row is a label and a
 * one-line hint on the leading side with one control on the trailing side.
 * Desktop's `SettingsLayout` (`SettingsSection`, `SettingsGroup`,
 * `SettingsRow`, `SettingsSubRow`) renders these, and so do the shared
 * project settings dialog and the Code Graph summary.
 *
 * A row's control moves under its label only on a phone-width screen; in the
 * settings column it always keeps the trailing side.
 */

export interface SettingsRowsSectionProps {
  readonly title?: ReactNode;
  readonly description?: ReactNode;
  /**
   * A link on the title's line, at its trailing end, that leaves the page
   * for what the section is about ("View profile"). A link only: anything
   * that changes a setting stays a row in the box.
   */
  readonly titleLink?: ReactNode;
  /** Id for the heading, so the section is named by it. */
  readonly headingId?: string;
  readonly ariaLabel?: string;
  readonly dataTestId?: string;
  /**
   * Grow to fill the rest of a flex column whose height its host sets, such
   * as a full-height page, and pass that height on to a `fill` group. Off by
   * default. The section never shrinks below its content's minimum, so a
   * short page scrolls instead of clipping it; see {@link FILL_CLASS}.
   */
  readonly fill?: boolean;
  /**
   * One quiet line under the section's box, such as a note on how the data
   * the rows control is handled or a link to read more. Text only; an action
   * still lives in a row.
   */
  readonly footer?: ReactNode;
  readonly children?: ReactNode;
}

/**
 * Grows into the remaining height of a flex column its host sizes. The zero
 * basis (not `flex-1`'s `0%`, which an indefinite height reads as the content
 * height) keeps a scrolling list inside from counting its full length toward
 * the minimum: the minimum is the heading and the `fill` group's own minimum.
 */
const FILL_CLASS = 'grow basis-0';

/**
 * One group of related settings: the heading sits over the section's box,
 * on the box's outer left edge, and whitespace alone separates sections.
 * The heading holds only text, plus at most one link out (`titleLink`);
 * every action lives in a row inside the box.
 */
export function SettingsRowsSection({
  title,
  description,
  titleLink,
  headingId,
  ariaLabel,
  dataTestId,
  fill = false,
  footer,
  children,
}: SettingsRowsSectionProps): JSX.Element {
  return (
    <section
      className={
        fill ? `flex flex-col gap-3 ${FILL_CLASS}` : 'flex flex-col gap-3'
      }
      aria-labelledby={title && headingId ? headingId : undefined}
      aria-label={ariaLabel}
      data-testid={dataTestId}
    >
      {title || description ? (
        <Stack gap="tight">
          {title ? (
            titleLink ? (
              <div className="flex items-center justify-between gap-4">
                <Heading level={2} variant="section" id={headingId}>
                  {title}
                </Heading>
                <span className="shrink-0">{titleLink}</span>
              </div>
            ) : (
              <Heading level={2} variant="section" id={headingId}>
                {title}
              </Heading>
            )
          ) : null}
          {description ? (
            <div className="text-xs text-pretty fg-secondary">
              {description}
            </div>
          ) : null}
        </Stack>
      ) : null}
      {children}
      {footer ? (
        <div className="text-xs text-pretty fg-secondary">{footer}</div>
      ) : null}
    </section>
  );
}

export interface SettingsRowsGroupProps {
  readonly dataTestId?: string;
  /** Names the box as a group for assistive technology. */
  readonly ariaLabel?: string;
  /**
   * Dims and blocks the rows while a parent setting turns them off. The box
   * is `inert`, so the keyboard cannot reach or flip a control in it either.
   */
  readonly disabled?: boolean;
  /**
   * `box` groups the rows in the settings box, as on a Settings page.
   * `plain` is rows separated by hairlines with no box, for a surface that
   * is already a card, such as a dialog.
   * `list` is rows separated by hairlines with no box and no padding around
   * each row, so every row is its own 40px line: a list of figures in a
   * panel, sheet or popover (cost and usage rows, design call 1C,
   * 2026-10-31).
   */
  readonly surface?: 'box' | 'plain' | 'list';
  /**
   * For a `plain` group that is all its host shows, such as a dialog's body:
   * the first row drops its top padding and the last its bottom padding, so
   * the host's own inset is the only space around the list and the rows do
   * not stand a second gap off the dialog's header and footer. Off by
   * default.
   */
  readonly flush?: boolean;
  /**
   * Host-owned replay marker for rows that render user content, such as
   * instruction text. The heading above the box stays recorded. Set it from
   * mount; a recorder ignores a block class added to an element it has
   * already recorded. It never changes how the box looks.
   */
  readonly replayPrivacy?: { readonly blockClassName: string };
  /**
   * Take a `fill` section's remaining height for a scrolling list, while
   * the box ends at its last row, so a short list leaves the space under
   * the box empty. Off by default. The group must hold a scrolling child
   * with the `settings-fill-list` utility, which grows up to its rows'
   * height, before a last child that does not shrink, such as an action
   * footer. When the rows outgrow the space they scroll inside the box and
   * the footer stays in view. See {@link FILL_BOX_CLASS}.
   */
  readonly fill?: boolean;
  /**
   * A row that joins the group after the group first showed opens to its
   * height and fades in, so the rows under it move down instead of jumping.
   * For a list whose rows arrive or change lists on their own, such as a
   * provider that has just connected. The rows the group first shows never
   * animate. Off by default.
   */
  readonly rowEnterMotion?: boolean;
  readonly children?: ReactNode;
}

/** A row's entrance: quick to start, under the 300ms a list change can take. */
const ROW_ENTER_MS = 200;
const ROW_ENTER_EASING = 'cubic-bezier(0.23, 1, 0.32, 1)';

/** Opens one row that has just joined a group, from nothing to its size. */
function playRowEnter(row: HTMLElement): void {
  const reducedMotion =
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  const { height } = row.getBoundingClientRect();
  if (height === 0 || typeof row.animate !== 'function') return;
  if (reducedMotion) {
    // No movement: the row is in its place at once and only fades in.
    row.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: ROW_ENTER_MS,
      easing: 'ease-out',
    });
    return;
  }
  const style = getComputedStyle(row);
  const overflow = row.style.overflow;
  // Clipped only while it opens: at rest a row's press highlight runs past
  // its sides into the box's padding.
  row.style.overflow = 'clip';
  const restore = (): void => {
    row.style.overflow = overflow;
  };
  row
    .animate(
      [
        { height: '0px', paddingTop: '0px', paddingBottom: '0px', opacity: 0 },
        {
          height: `${height}px`,
          paddingTop: style.paddingTop,
          paddingBottom: style.paddingBottom,
          opacity: 1,
        },
      ],
      { duration: ROW_ENTER_MS, easing: ROW_ENTER_EASING },
    )
    .finished.then(restore, restore);
}

/**
 * Plays {@link playRowEnter} on each row added to the group after it
 * mounted. The observer starts once the first rows are in, so they show as
 * they are.
 *
 * A row that only swaps its element (a provider row going from its row to
 * its "Downloading…" row and back) is not a new row: React removes the old
 * element and adds the new one in the same commit, so an addition paired
 * with a removal in the same batch is a swap in place and does not open
 * from nothing. Without this the row collapsed and grew back, as if it had
 * left the list for a moment (Daniil, 2026-11-30).
 */
function useRowEnterMotion(
  group: RefObject<HTMLDivElement | null>,
  enabled: boolean,
): void {
  useEffect(() => {
    const element = group.current;
    if (!enabled || !element) return undefined;
    const observer = new MutationObserver((records) => {
      let swapped = 0;
      for (const record of records) {
        for (const node of record.removedNodes) {
          if (node instanceof HTMLElement) swapped += 1;
        }
      }
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement) || node.parentElement !== element)
            continue;
          if (swapped > 0) {
            swapped -= 1;
            continue;
          }
          playRowEnter(node);
        }
      }
    });
    observer.observe(element, { childList: true });
    return (): void => observer.disconnect();
  }, [group, enabled]);
}

const PLAIN_GROUP_CLASS = 'flex flex-col divide-y *:py-3';
const LIST_GROUP_CLASS = 'flex flex-col divide-y';
const FLUSH_GROUP_CLASS = '*:first:pt-0 *:last:pb-0';

/**
 * A `fill` box. The box itself grows into the section, so its minimum stays
 * the list's minimum plus the footer's real height (see {@link FILL_CLASS}),
 * but only the list grows inside it, up to its rows. The box's surface,
 * the one {@link SETTINGS_GROUP_CLASS} draws, is a layer behind the rows
 * that ends at the last child's bottom edge (`settings-fill-box` in the
 * shared tokens stylesheet), so the unused height under the footer stays
 * transparent.
 */
const FILL_BOX_CLASS = `settings-fill-box flex flex-col divide-y px-4 settings-row-dividers *:-mx-4 *:px-4 *:py-3 ${FILL_CLASS} before:rounded-lg before:bg-secondary before:ring-[length:var(--border-hairline)] before:ring-line-base`;

/**
 * The box a section's rows live in: the shared settings group (the secondary
 * surface with a hairline edge). Every direct child is one row: it gets the
 * row's vertical padding, and an inset hairline splits it from the row above.
 */
export function SettingsRowsGroup({
  dataTestId,
  ariaLabel,
  disabled,
  surface = 'box',
  replayPrivacy,
  fill = false,
  flush = false,
  rowEnterMotion = false,
  children,
}: SettingsRowsGroupProps): JSX.Element {
  const groupRef = useRef<HTMLDivElement | null>(null);
  useRowEnterMotion(groupRef, rowEnterMotion);
  const surfaceClass =
    surface === 'list'
      ? fill
        ? `${LIST_GROUP_CLASS} ${FILL_CLASS}`
        : LIST_GROUP_CLASS
      : surface === 'plain'
        ? fill
          ? `${PLAIN_GROUP_CLASS} ${FILL_CLASS}`
          : PLAIN_GROUP_CLASS
        : fill
          ? FILL_BOX_CLASS
          : SETTINGS_GROUP_CLASS;
  const replayClass = replayPrivacy ? `${replayPrivacy.blockClassName} ` : '';
  const disabledClass = disabled ? ' pointer-events-none opacity-50' : '';
  const flushClass =
    flush && surface === 'plain' ? ` ${FLUSH_GROUP_CLASS}` : '';
  return (
    <div
      ref={groupRef}
      role={ariaLabel ? 'group' : undefined}
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      inert={disabled}
      data-testid={dataTestId}
      data-surface={surface}
      className={`${replayClass}${surfaceClass}${flushClass}${disabledClass}`}
    >
      {/* A notice inside a row is part of that row's content, not a card.
          Always mounted, so toggling a notice keeps the rows' state. Its
          actions take the 13px/18px label of every Settings button. */}
      <NoticeShapeProvider shape="default" actionSize="compact">
        {children}
      </NoticeShapeProvider>
    </div>
  );
}

/**
 * Targets in a row's text that keep their own click: controls, links, labels
 * that already name a control, and the code values settings text leaves
 * selectable.
 */
const ROW_TEXT_OWN_CLICK_SELECTOR =
  'a, button, input, select, textarea, label[for], [role="button"], [role="link"], code, pre, .font-mono';

const ROW_TOGGLE_SELECTOR = '[role="switch"], input[type="checkbox"]';

/**
 * Settings text is not selectable, so a click on a row's label or
 * explanation flips the row's switch, as if it had landed on the switch. Only
 * a row with exactly one switch or checkbox does this; with more, a click on
 * the text could mean either.
 */
export function useRowToggleClick(): {
  readonly controlRef: RefObject<HTMLDivElement | null>;
  readonly onRowClick: (event: MouseEvent<HTMLDivElement>) => void;
} {
  const controlRef = useRef<HTMLDivElement>(null);
  const onRowClick = (event: MouseEvent<HTMLDivElement>): void => {
    const control = controlRef.current;
    const target = event.target;
    if (!control || !(target instanceof Element) || control.contains(target)) {
      return;
    }
    // A control's menu renders in a portal, outside the row, yet React still
    // bubbles its clicks here: choosing a quiet dropdown's option must not
    // flip the switch beside it.
    if (!event.currentTarget.contains(target)) {
      return;
    }
    // A double or triple click repeats the first press, and a click that ends
    // a drag-select is selecting text, not asking for the switch.
    const selection = target.ownerDocument.defaultView?.getSelection();
    if (event.detail > 1 || (selection && !selection.isCollapsed)) {
      return;
    }
    const ownClickTarget = target.closest(ROW_TEXT_OWN_CLICK_SELECTOR);
    if (ownClickTarget && event.currentTarget.contains(ownClickTarget)) {
      return;
    }
    const toggles = control.querySelectorAll<HTMLElement>(ROW_TOGGLE_SELECTOR);
    const toggle = toggles.length === 1 ? toggles[0] : undefined;
    if (
      !toggle ||
      toggle.matches(':disabled') ||
      toggle.getAttribute('aria-disabled') === 'true'
    ) {
      return;
    }
    toggle.click();
  };
  return { controlRef, onRowClick };
}

export interface SettingsRowsRowProps {
  readonly label: ReactNode;
  readonly description?: ReactNode;
  /** The row's control, aligned to the trailing edge. */
  readonly control?: ReactNode;
  /** Id of the control the label names, so clicking the label activates it. */
  readonly htmlFor?: string;
  readonly labelId?: string;
  readonly dataTestId?: string;
  /**
   * A fact rather than a setting: the label keeps its own width and the
   * value takes the rest of the row, wrapping on the trailing edge, so a
   * long value never runs into its label. Detail pages set it on every row
   * whose control is a `SettingsRowsValue`.
   */
  readonly fact?: boolean;
  /**
   * Content under the label that belongs to this row: an editor, a status
   * line, or `SettingsRowsSubRow`s for settings that depend on this one.
   */
  readonly children?: ReactNode;
  /**
   * Space before and between the row's child blocks; callers add no margins.
   * Defaults to 12px under a row with a control and 8px under a label alone,
   * so a label is never farther from its text area than the text area is
   * from the dividers.
   */
  readonly contentGap?: SpaceRole;
  /**
   * `top` is for a control taller than one line, a text area: the label
   * starts at the control's top, set down so its first line sits on the
   * control's first line of text. `title` puts a one-line value on the
   * title's own line, above the subtitle, for a list of figures (an amount
   * beside what it was for). Every other row centers (the default).
   */
  readonly align?: 'center' | 'top' | 'title';
}

interface RowLineProps extends SettingsRowsRowProps {
  readonly labelClassName: string;
  readonly gapClassName: string;
  /** Marks a top-level row's label; a sub-row's label is not a row label. */
  readonly rowLabel: boolean;
  /** A dependent row inside its parent: it draws its own hairline above. */
  readonly subRow?: boolean;
}

function RowLine({
  label,
  description,
  control,
  htmlFor,
  labelId,
  dataTestId,
  fact = false,
  align = 'center',
  children,
  labelClassName,
  gapClassName,
  rowLabel,
  subRow = false,
}: RowLineProps): JSX.Element {
  const { controlRef, onRowClick } = useRowToggleClick();
  const rowLabelMarker = rowLabel ? '' : undefined;
  const generatedDescriptionId = useId();
  const descriptionId = description ? generatedDescriptionId : undefined;
  return (
    <div
      // A sub-row's hairline runs through the box's trailing padding
      // (`px-4` in the settings group), and sits the row's own padding
      // above its text. It starts at the sub-row's text, so past the mark
      // column when the sub-row leads with a mark (`settings-sub-row-divider`).
      className={`flex flex-col ${gapClassName}${subRow ? ' settings-sub-row-divider -mr-4 border-t pr-4 pt-3' : ''}`}
      data-testid={dataTestId}
    >
      {/* The control moves under its label only on a phone-width screen.
          The line keeps the row's 40px height for its control, and for a
          label that is the whole row. A label over a block of its own (a
          text area, a list) is only as tall as its text, so the label sits
          no farther from its block than the block sits from the dividers. */}
      <div
        className={`flex ${control ? 'min-h-10' : 'only:min-h-10'} justify-between gap-x-6 gap-y-2 max-sm:flex-wrap ${align === 'center' ? 'items-center' : 'items-start'}`}
        // Marks the label-and-control line for the shared stylesheet, which
        // lets a label naming a button or dropdown pass the pointer through
        // (`[data-settings-row-line]` in canopy-tokens-core.css).
        data-settings-row-line=""
        onClick={onRowClick}
      >
        <div
          className={
            fact
              ? 'shrink-0 flex flex-col gap-0.5'
              : `min-w-0 flex-1 flex flex-col gap-0.5 max-sm:min-w-[min(100%,12rem)] ${align === 'top' ? 'pt-1.25' : ''}`
          }
        >
          {htmlFor ? (
            <label
              id={labelId}
              htmlFor={htmlFor}
              className={labelClassName}
              data-settings-row-label={rowLabelMarker}
            >
              {label}
            </label>
          ) : (
            <div
              id={labelId}
              className={labelClassName}
              data-settings-row-label={rowLabelMarker}
            >
              {label}
            </div>
          )}
          {description ? (
            <div
              id={descriptionId}
              className="text-caption text-pretty fg-secondary"
            >
              {description}
            </div>
          ) : null}
        </div>
        {control ? (
          <div
            ref={controlRef}
            className={
              fact
                ? 'flex min-w-0 flex-1 items-center justify-end gap-2'
                : 'flex max-w-full shrink-0 items-center gap-2'
            }
          >
            {/* The control adds the description to its `aria-describedby`. */}
            <SettingsRowDescriptionContext.Provider value={descriptionId}>
              <QuietSecondaryButtons value>{control}</QuietSecondaryButtons>
            </SettingsRowDescriptionContext.Provider>
          </div>
        ) : null}
      </div>
      {/* A failure under a row is a line of the row, not a box in the box. */}
      <ErrorBannerShapeProvider shape="row">
        {children}
      </ErrorBannerShapeProvider>
    </div>
  );
}

/**
 * One setting: its label and explanation on the leading side, its control on
 * the trailing side. The label keeps the primary ink at the heavier weight;
 * the explanation takes the secondary ink.
 */
export function SettingsRowsRow(props: SettingsRowsRowProps): JSX.Element {
  return (
    <RowLine
      {...props}
      labelClassName="block text-s font-medium fg-primary"
      // A label over a block of its own sits 8px from it, inside the 12px
      // the block keeps from the row's dividers; a row with a control keeps
      // 12px between its line and what is under it.
      gapClassName={
        SPACE_ROLE_GAP_CLASS[
          props.contentGap ?? (props.control ? 'item' : 'inline')
        ]
      }
      rowLabel
    />
  );
}

export interface SettingsRowsValueProps {
  readonly dataTestId?: string;
  /**
   * `title` draws the value as the row's title is drawn (size, weight and
   * ink), for a figure that reads on the title's line as its peer: an amount
   * beside what it was for. `value` (the default) is the quieter fact.
   */
  readonly emphasis?: 'value' | 'title';
  /** Tabular figures for counts, amounts and times. */
  readonly numeric?: boolean;
  /** A monospaced value (a key, a path, a score); breaks anywhere. */
  readonly mono?: boolean;
  /** Full value on hover. */
  readonly title?: string;
  readonly children?: ReactNode;
}

/**
 * A fact's value in a row's `control` slot: body text in the secondary ink,
 * on the trailing edge, wrapping long words. Pair it with the row's `fact`
 * layout so the value, not the label, gives way in a narrow column. Detail
 * pages show their facts as rows with this value (docs/design/pages.md).
 */
export function SettingsRowsValue({
  dataTestId,
  emphasis = 'value',
  numeric = false,
  mono = false,
  title,
  children,
}: SettingsRowsValueProps): JSX.Element {
  return (
    <span
      className={`min-w-0 text-right text-s ${emphasis === 'title' ? 'font-medium fg-primary' : 'fg-secondary'}${mono ? ' break-all font-mono' : ' break-words'}${numeric ? ' tabular-nums' : ''}`}
      data-testid={dataTestId}
      title={title}
    >
      {children}
    </span>
  );
}

export type SettingsRowsSubRowProps = Omit<SettingsRowsRowProps, 'labelId'>;

/**
 * A setting that depends on the row it sits in, such as the maximum behind a
 * "Limit…" switch. It goes in the parent row's children. A hairline splits
 * it from the row above, as one splits every row: it starts at the row's
 * text and runs to the box's trailing edge. Its label takes the regular
 * weight so the parent stays the row's heading.
 */
export function SettingsRowsSubRow(
  props: SettingsRowsSubRowProps,
): JSX.Element {
  return (
    <RowLine
      {...props}
      labelClassName="block text-xs fg-primary"
      gapClassName={SPACE_ROLE_GAP_CLASS[props.contentGap ?? 'inline']}
      rowLabel={false}
      subRow
    />
  );
}
