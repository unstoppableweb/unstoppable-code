'use client';

import { ControlButton } from '@canopy/ui-shared/components';
import { TrayRowHeader, TrayRowSurface } from '@canopy/ui-shared/components';
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useId,
  useRef,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  Button,
  DetailSeparator,
  DrawerInspectorAction,
  Tooltip,
  useShimmerPhase,
  ShimmerCopies,
} from '@canopy/ui-shared/components';
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { DRAWER_ITEM_ACTIONS_CLASS } from '@canopy/ui-shared/lib';
import { revealInList } from './drawer-layout';

import { DrawerRowPresentationContext } from './drawer-presentation';
import { Divider } from '@canopy/ui-shared/components';

const DETAIL_FADE_MASK =
  'linear-gradient(to right, black calc(100% - 24px), transparent)';

function RowDetail({
  children,
  compact = false,
}: {
  readonly children: ReactNode;
  readonly compact?: boolean;
}): JSX.Element {
  const ref = useRef<HTMLSpanElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = (): void =>
      setOverflowing(node.scrollWidth > node.clientWidth);
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    for (const child of node.querySelectorAll(':scope > *, :scope > * > *'))
      observer.observe(child);
    return (): void => observer.disconnect();
  }, []);
  return (
    <span
      ref={ref}
      className={`min-w-0 truncate text-s fg-tertiary ${compact ? '' : 'flex-1'}`}
      data-overflowing={overflowing ? 'true' : undefined}
      style={
        overflowing
          ? { maskImage: DETAIL_FADE_MASK, WebkitMaskImage: DETAIL_FADE_MASK }
          : undefined
      }
    >
      {children}
    </span>
  );
}

function InspectorReveal({
  animate,
  children,
}: {
  readonly animate: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (
      !animate ||
      !node ||
      typeof node.animate !== 'function' ||
      (typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    )
      return;
    const animation = node.animate(
      [
        { opacity: 0, transform: 'translateY(-3px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      { duration: 160, easing: 'cubic-bezier(0.215,0.61,0.355,1)' },
    );
    return (): void => animation.cancel();
  }, [animate]);
  return (
    <div ref={ref} className="flex flex-col gap-2">
      {children}
    </div>
  );
}

export interface DrawerRowInspector {
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly render: () => ReactNode;
  readonly footer?: ReactNode;
}

export interface DrawerRowProps {
  readonly rowKey: string;
  readonly testId: string;
  readonly glyph: ReactNode;
  readonly name: ReactNode;
  readonly detail?: ReactNode;
  readonly status?: ReactNode;
  readonly trailing?: ReactNode;
  readonly trailingOverflow?: 'keep' | 'clip';
  readonly action?: ReactNode;
  readonly openAction?: {
    readonly label: string;
    readonly onClick: () => void;
    readonly external?: boolean;
  };
  readonly headerAccessory?: ReactNode;
  readonly attention?: boolean;
  readonly running?: boolean;
  readonly inspector?: DrawerRowInspector;
  readonly listRef: RefObject<HTMLDivElement | null>;
  readonly topInset: number;
}

export function DrawerRow({
  rowKey,
  testId,
  glyph,
  name,
  detail,
  status,
  trailing,
  trailingOverflow = 'keep',
  action,
  openAction,
  headerAccessory,
  attention = false,
  running = false,
  inspector,
  listRef,
  topInset,
}: DrawerRowProps): JSX.Element {
  const presentation = useContext(DrawerRowPresentationContext);
  const modal = presentation === 'modal';
  const redesigned = presentation !== 'legacy';
  const nameId = useId();
  const navigation = presentation === 'legacy' ? undefined : openAction;
  const navigationInHeader = navigation !== undefined && (modal || !action);
  const linkRow = navigation !== undefined && !inspector && !action && !modal;
  const headerAction = navigationInHeader ? (
    <Tooltip label={navigation.label}>
      <Button
        variant="ghost"
        size="compact"
        iconOnly
        aria-label={navigation.label}
        data-testid="background-tray-row-open"
        onClick={navigation.onClick}
      >
        <ArrowUpRightIcon />
      </Button>
    </Tooltip>
  ) : (
    action
  );
  const [animateDetails, setAnimateDetails] = useState(false);
  const actionGroup =
    redesigned && navigation && action ? (
      <span className="flex items-center">
        <Tooltip label={navigation.label}>
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            aria-label={navigation.label}
            data-testid="background-tray-row-open"
            onClick={navigation.onClick}
          >
            <ArrowUpRightIcon />
          </Button>
        </Tooltip>
        {action}
      </span>
    ) : (
      headerAction
    );
  const inspectorId = useId();
  const ref = useRef<HTMLLIElement>(null);
  const open = inspector?.open === true;
  const hasFooter = Boolean(
    inspector?.footer || (navigation && !navigationInHeader && !redesigned),
  );
  const shimmering = running && !open;
  const shimmerStyle = useShimmerPhase(shimmering);
  const revealClass =
    modal || attention || open ? '' : DRAWER_ITEM_ACTIONS_CLASS;
  const hasName = name !== null && name !== undefined && name !== '';
  useEffect(() => {
    const list = listRef.current;
    const row = ref.current;
    if (modal || !open || !list || !row) return;
    revealInList(list, row, topInset);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() =>
      revealInList(list, row, topInset),
    );
    observer.observe(row);
    return (): void => observer.disconnect();
  }, [listRef, open, topInset, modal]);
  const leading = open ? (
    <ChevronDownIcon aria-hidden="true" className="fg-tertiary" />
  ) : inspector ? (
    <>
      <span className="flex group-hover/row:hidden group-focus-within/row:hidden">
        {glyph}
      </span>
      <span className="hidden fg-tertiary group-hover/row:flex group-focus-within/row:flex">
        <ChevronRightIcon aria-hidden="true" />
      </span>
    </>
  ) : (
    glyph
  );
  const legacyContent = (
    <>
      <span
        aria-hidden="true"
        className="flex w-3.5 shrink-0 justify-center fg-tertiary"
      >
        {leading}
      </span>
      <span
        id={nameId}
        className={`min-w-0 truncate ${
          detail === undefined ? 'flex-1' : 'max-w-1/2 shrink-0'
        } ${
          open
            ? 'fg-secondary group-hover/row:fg-primary'
            : shimmering
              ? 'canopy-text-shimmer-strong'
              : 'fg-primary'
        }`}
        style={shimmerStyle}
      >
        {name}
        {!open && shimmering && <ShimmerCopies>{name}</ShimmerCopies>}
      </span>
      {detail !== undefined &&
        (open ? (
          <span className="min-w-0 flex-1" />
        ) : (
          <RowDetail>{detail}</RowDetail>
        ))}
      {!headerAccessory && trailing !== undefined && (
        <span className="shrink-0 text-s tabular-nums fg-tertiary">
          {trailing}
        </span>
      )}
    </>
  );
  const content = redesigned ? (
    <>
      <span
        aria-hidden="true"
        className="flex w-3.5 shrink-0 justify-center fg-tertiary"
      >
        {leading}
      </span>
      <span className="flex min-w-0 flex-1 items-center">
        <span
          id={nameId}
          className={`min-w-0 truncate ${open ? 'fg-secondary' : shimmering ? 'canopy-text-shimmer-strong' : 'fg-primary'}`}
          style={shimmerStyle}
        >
          {name}
          {!open && shimmering && <ShimmerCopies>{name}</ShimmerCopies>}
        </span>
        {detail !== undefined && (
          <span className="flex min-w-0 pl-1.5">
            <RowDetail compact>{detail}</RowDetail>
          </span>
        )}
        {status !== undefined && (
          <span
            className="inline-flex min-w-0 shrink-0 items-center text-s tabular-nums fg-tertiary"
            style={{ WebkitTextFillColor: 'currentColor' }}
            data-testid="background-tray-inline-status"
          >
            {hasName && <DetailSeparator />}
            <span className="truncate">{status}</span>
          </span>
        )}
        {trailing !== undefined && (
          <span
            className={`${trailingOverflow === 'clip' ? 'flex min-w-0 flex-1 overflow-hidden' : 'shrink-0'} pl-2.5 text-s tabular-nums fg-tertiary`}
          >
            {trailing}
          </span>
        )}
      </span>
    </>
  ) : (
    legacyContent
  );
  return (
    <TrayRowSurface
      ref={ref}
      modal={modal}
      open={open}
      actionable={Boolean(inspector || navigation || action)}
      data-tray-row={rowKey}
      data-testid={testId}
    >
      <TrayRowHeader
        modalClosed={modal && !open}
        layout={
          modal && !navigationInHeader
            ? 'modal'
            : presentation === 'legacy'
              ? 'legacy'
              : 'compact'
        }
      >
        {inspector || linkRow ? (
          <>
            <ControlButton
              presentation="card-open"
              appearance={{}}
              aria-labelledby={nameId}
              aria-expanded={inspector ? open : undefined}
              aria-controls={inspector && open ? inspectorId : undefined}
              onClick={(event): void => {
                if (!inspector) {
                  navigation?.onClick();
                  return;
                }
                setAnimateDetails(modal && event.detail > 0);
                inspector.onToggle();
              }}
              data-testid={
                inspector
                  ? 'background-tray-row-toggle'
                  : 'background-tray-row-open'
              }
            />
            <div className="pointer-events-none flex h-9 min-w-0 flex-1 items-center gap-2.5 pl-2.75">
              {content}
            </div>
          </>
        ) : (
          <div className="flex h-9 min-w-0 flex-1 items-center gap-2.5 pl-2.75">
            {content}
          </div>
        )}
        {!redesigned && headerAccessory && (
          <>
            <span className="relative shrink-0">{headerAccessory}</span>
            {trailing !== undefined && (
              <span className="shrink-0 text-s tabular-nums fg-tertiary">
                {trailing}
              </span>
            )}
          </>
        )}
        <span className="flex shrink-0 items-center">
          {redesigned && headerAccessory && (
            <span
              className={`relative z-10 flex shrink-0 items-center ${revealClass}`}
            >
              {headerAccessory}
            </span>
          )}
          {linkRow ? (
            <span
              aria-hidden="true"
              className={`pointer-events-none flex w-7 shrink-0 justify-center fg-tertiary ${revealClass}`}
            >
              {navigation?.external === true ? (
                <ArrowUpRightIcon />
              ) : (
                <ChevronRightIcon />
              )}
            </span>
          ) : (
            (!modal || navigationInHeader) && (
              <span
                className={`relative z-10 flex shrink-0 items-center justify-end ${presentation === 'legacy' ? 'w-14' : 'min-w-7'} ${revealClass}`}
              >
                {actionGroup}
              </span>
            )
          )}
        </span>
      </TrayRowHeader>
      {open && inspector && (
        <div
          id={inspectorId}
          className={`flex flex-col gap-2 text-s fg-tertiary ${modal ? 'px-3 pb-2' : `pl-8.75 pr-1 ${presentation === 'legacy' ? 'pb-1' : 'pb-2'}`}`}
          data-testid="background-tray-inspector"
        >
          {presentation === 'legacy' && (
            <div className="pb-1 pr-9.5 empty:hidden">
              <Divider aria-hidden />
            </div>
          )}
          <InspectorReveal animate={animateDetails}>
            {inspector.render()}
            {hasFooter && (
              <InspectorFooter
                action={navigationInHeader ? undefined : navigation}
              >
                {inspector.footer}
              </InspectorFooter>
            )}
          </InspectorReveal>
        </div>
      )}
    </TrayRowSurface>
  );
}

export function InspectorSubtitle({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const presentation = useContext(DrawerRowPresentationContext);
  return (
    <div
      data-testid="background-tray-subtitle"
      className={`min-w-0 text-s fg-tertiary ${presentation === 'modal' ? 'pl-6' : 'pr-9.5'}`}
    >
      {children}
    </div>
  );
}

export function InspectorSection({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const presentation = useContext(DrawerRowPresentationContext);
  if (presentation === 'legacy') return <>{children}</>;
  return (
    <div
      className="flex flex-col gap-2"
      data-testid="background-tray-inspector-section"
    >
      {children}
    </div>
  );
}

export function InspectorFooter({
  children,
  action,
}: {
  readonly children?: ReactNode;
  readonly action?: { readonly label: string; readonly onClick: () => void };
}): JSX.Element {
  const modal = useContext(DrawerRowPresentationContext) === 'modal';
  const leading = modal || children == null;
  return (
    <div
      className={`pt-2 flex items-center gap-3 text-s ${leading ? '' : 'pr-9.5 justify-end'}`}
    >
      {children}
      {action && (
        <InspectorOpenAction
          placement={leading ? 'block' : 'footer'}
          label={action.label}
          onClick={action.onClick}
        />
      )}
    </div>
  );
}

export function InspectorOpenAction({
  label,
  onClick,
  placement = 'block',
}: {
  readonly placement?: 'block' | 'footer';
  readonly label: string;
  readonly onClick: () => void;
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center">
      <DrawerInspectorAction
        alignment={placement === 'footer' ? 'trailing' : 'leading'}
        onClick={onClick}
        data-testid="background-tray-inspector-open"
      >
        {label}
      </DrawerInspectorAction>
    </div>
  );
}
