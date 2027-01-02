'use client';

import {
  SPACE_ROLE_GAP_CLASS,
  Stack,
  type SpaceRole,
} from '../../primitives/Stack';
import {
  createContext,
  useContext,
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
import { Skeleton } from '../../primitives/Skeleton';
import { DelayedLoadingPlaceholder } from '../DelayedLoadingPlaceholder';
import { SETTINGS_GROUP_CLASS } from './SettingsCard';
import { SettingsRowDescriptionContext } from '../../primitives/SettingsRowDescription';

export { useSettingsRowDescriptionId } from '../../primitives/SettingsRowDescription';

export interface SettingsRowsSectionProps {
  readonly title?: ReactNode;
  readonly description?: ReactNode;
  readonly titleLink?: ReactNode;
  readonly headingId?: string;
  readonly ariaLabel?: string;
  readonly dataTestId?: string;
  readonly fill?: boolean;
  readonly footer?: ReactNode;
  readonly children?: ReactNode;
}

const FILL_CLASS = 'grow basis-0';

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

const CompactRowsContext = createContext(false);

export interface SettingsRowsGroupProps {
  readonly dataTestId?: string;
  readonly ariaLabel?: string;
  readonly disabled?: boolean;
  readonly surface?: 'box' | 'plain' | 'list' | 'compact';
  readonly flush?: boolean;
  readonly replayPrivacy?: { readonly blockClassName: string };
  readonly fill?: boolean;
  readonly rowEnterMotion?: boolean;
  readonly children?: ReactNode;
}

const ROW_ENTER_MS = 200;
const ROW_ENTER_EASING = 'cubic-bezier(0.23, 1, 0.32, 1)';

function playRowEnter(row: HTMLElement): void {
  const reducedMotion =
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  const { height } = row.getBoundingClientRect();
  if (height === 0 || typeof row.animate !== 'function') return;
  if (reducedMotion) {
    row.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: ROW_ENTER_MS,
      easing: 'ease-out',
    });
    return;
  }
  const style = getComputedStyle(row);
  const overflow = row.style.overflow;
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
const COMPACT_GROUP_CLASS = 'flex flex-col divide-y *:py-4';
const FLUSH_GROUP_CLASS = '*:first:pt-0 *:last:pb-0';

const FILL_BOX_CLASS = `settings-fill-box flex flex-col divide-y px-4 settings-row-dividers *:-mx-4 *:px-4 *:py-3 ${FILL_CLASS} before:rounded-lg before:bg-secondary before:ring-[length:var(--border-hairline)] before:ring-line-base`;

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
    surface === 'compact'
      ? COMPACT_GROUP_CLASS
      : surface === 'list'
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
      <CompactRowsContext.Provider value={surface === 'compact'}>
        <NoticeShapeProvider shape="default" actionSize="compact">
          {children}
        </NoticeShapeProvider>
      </CompactRowsContext.Provider>
    </div>
  );
}

const COMPACT_LABEL_CLASS = 'block text-xs fg-primary';

const ROW_TEXT_OWN_CLICK_SELECTOR =
  'a, button, input, select, textarea, label[for], [role="button"], [role="link"], code, pre, .font-mono';

const ROW_TOGGLE_SELECTOR = '[role="switch"], input[type="checkbox"]';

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
    if (!event.currentTarget.contains(target)) {
      return;
    }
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
  readonly control?: ReactNode;
  readonly controlLoading?: boolean;
  readonly htmlFor?: string;
  readonly labelId?: string;
  readonly dataTestId?: string;
  readonly fact?: boolean;
  readonly children?: ReactNode;
  readonly contentGap?: SpaceRole;
  readonly align?: 'center' | 'top' | 'title';
}

interface RowLineProps extends SettingsRowsRowProps {
  readonly labelClassName: string;
  readonly gapClassName: string;
  readonly rowLabel: boolean;
  readonly subRow?: boolean;
}

function RowLine({
  label,
  description,
  control,
  controlLoading = false,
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
  const compact = useContext(CompactRowsContext);
  const { controlRef, onRowClick } = useRowToggleClick();
  const rowLabelMarker = rowLabel ? '' : undefined;
  const generatedDescriptionId = useId();
  const descriptionId = description ? generatedDescriptionId : undefined;
  return (
    <div
      className={`flex flex-col ${gapClassName}${subRow ? ' settings-sub-row-divider -mr-4 border-t pr-4 pt-3' : ''}`}
      data-testid={dataTestId}
    >
      <div
        className={`flex ${compact ? 'min-h-7' : control ? 'min-h-10' : 'only:min-h-10'} justify-between gap-x-6 gap-y-2 max-sm:flex-wrap ${align === 'center' ? 'items-center' : 'items-start'}`}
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
              className={compact ? COMPACT_LABEL_CLASS : labelClassName}
              data-settings-row-label={rowLabelMarker}
            >
              {label}
            </label>
          ) : (
            <div
              id={labelId}
              className={compact ? COMPACT_LABEL_CLASS : labelClassName}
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
            <SettingsRowDescriptionContext.Provider value={descriptionId}>
              <QuietSecondaryButtons value>
                {controlLoading ? (
                  <DelayedLoadingPlaceholder>
                    <Skeleton loading>
                      <div className="flex items-center gap-2">{control}</div>
                    </Skeleton>
                  </DelayedLoadingPlaceholder>
                ) : (
                  control
                )}
              </QuietSecondaryButtons>
            </SettingsRowDescriptionContext.Provider>
          </div>
        ) : null}
      </div>
      <ErrorBannerShapeProvider shape="row">
        {children}
      </ErrorBannerShapeProvider>
    </div>
  );
}

export function SettingsRowsRow(props: SettingsRowsRowProps): JSX.Element {
  return (
    <RowLine
      {...props}
      labelClassName="block text-s font-medium fg-primary"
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
  readonly emphasis?: 'value' | 'title';
  readonly numeric?: boolean;
  readonly mono?: boolean;
  readonly title?: string;
  readonly children?: ReactNode;
}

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
