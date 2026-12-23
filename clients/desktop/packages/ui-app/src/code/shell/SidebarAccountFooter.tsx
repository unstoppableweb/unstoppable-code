'use client';

import { ControlButton } from '@canopy/ui-shared/components';
import { Dot, type DotTone } from '@canopy/ui-shared/primitives/Badge';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FocusEvent,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  DisplayAvatar,
  HoverCard,
  Menu,
  RailIconButton,
  Surface,
} from '@canopy/ui-shared/components';
import {
  PersonIcon,
  RaisedHandIcon,
  SettingsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  SidebarAccountUsageCard,
  SidebarAccountUsageRow,
} from './SidebarAccountUsage';
import {
  sidebarAccountUsageSummary,
  sidebarUsagePoolAccountsWithoutUsage,
  type SidebarAccountUsage,
} from './sidebar-account-usage';

/** Pointer rest before the usage card opens, and the grace to cross onto it. */
const USAGE_CARD_OPEN_DELAY_MS = 300;
const USAGE_CARD_CLOSE_GRACE_MS = 150;
/**
 * Focus landing on the account button this soon after its menu closed is the
 * menu handing focus back, not a person tabbing in: the card stays closed.
 */
const MENU_FOCUS_RETURN_WINDOW_MS = 250;

/**
 * The sidebar's bottom-pinned account footer — trigger row + upward menu —
 * extracted from the desktop app's `SidebarAccountMenu` so the web portal
 * renders the same row instead of its own. Dumb by design: identity, plan
 * subtitle, attention state, rail actions and the menu's rows all come from
 * the host, which keeps its own data, banners and confirmations.
 */
export interface SidebarAccountIdentity {
  /** Visible account name; the fallback label when signed out. */
  readonly name: string;
  /** Fallback identity for people who have not set a display name. */
  readonly email?: string | null;
  /** Remote avatar. Only http(s) is rendered; anything else falls back. */
  readonly image?: string | null;
  /** Whether a principal is present (drives avatar vs person icon). */
  readonly signedIn: boolean;
  /** Replaces the name while a sign-in is in flight. */
  readonly signingIn?: boolean;
}

export type SidebarAccountIdentityTone = 'inherit' | 'warning' | 'destructive';

const IDENTITY_TONE_CLASS_NAMES: Record<SidebarAccountIdentityTone, string> = {
  inherit: '',
  warning: 'fg-warning',
  destructive: 'fg-destructive',
};

export interface SidebarAccountAttention {
  /** Tone of the dot over the avatar. */
  readonly dotTone: DotTone;
  /** Appended to the trigger's accessible label. */
  readonly label: string;
}

export interface SidebarAccountFooterProps {
  readonly identity: SidebarAccountIdentity;
  /** Second line under the name: plan subtitle / pill. */
  readonly subtitle?: ReactNode;
  /**
   * Plain-text equivalent of {@link subtitle} for the trigger's accessible
   * name (the node itself may be a pill or skeleton). Included so the name
   * matches everything the row visibly says.
   */
  readonly subtitleLabel?: string;
  /**
   * Connected agent accounts and their usage (CAN-10774): a line of logos and
   * percentages under the name, and a card above the row on hover or
   * keyboard focus. Omitted, `null` or no accounts: the row is unchanged.
   */
  readonly usage?: SidebarAccountUsage | null;
  readonly attention?: SidebarAccountAttention | null;
  /** Compact icon actions rendered to the right of the row (desktop: Feedback, Settings). */
  readonly railActions?: ReactNode;
  /**
   * The menu's rows, rendered by the host with the menu primitives.
   * Receives `close` so navigation rows can dismiss the menu; the theme
   * switch and similar in-place controls simply don't call it.
   */
  readonly menu: (close: () => void) => ReactNode;
  readonly menuAriaLabel?: string;
  /**
   * Accessible label for the signed-out trigger. Action-oriented by default
   * ("Sign in"), per docs/ux-writing.md; a host that renders a different
   * signed-out affordance passes its own.
   */
  readonly signedOutLabel?: string;
  /**
   * Ink for the identity text: `warning` and `destructive` are the desktop's
   * usage alerts. Defaults to inheriting the row's foreground.
   */
  readonly identityTone?: SidebarAccountIdentityTone;
  /** Host `data-*` attributes for the trigger (onboarding anchors and such). */
  readonly rowAttributes?: Readonly<Record<`data-${string}`, string>>;
  /**
   * Width of the menu popover. `default` is the 256px the web chat sidebar
   * uses; `compact` is the 224px that fits the desktop sidebar's denser
   * column.
   */
  readonly menuWidth?: 'default' | 'compact';
  /**
   * Re-enter the desktop sidebar's instant-feedback scope by name. The menu
   * portals out of the sidebar's subtree, so without this its rows would
   * animate the hover feedback the sidebar paints instantly. The desktop
   * stylesheet owns that scope; the web sidebar has none.
   */
  readonly menuInstantInteractions?: boolean;
  /** Extra classes on the footer's root (desktop adds `electron-no-drag`). */
  readonly className?: string;
  /** Lowest-priority banner slot above the account divider. */
  readonly footerBanner?: ReactNode;
  /**
   * Row rendered between the divider and the account row: the desktop's
   * computer picker in a window that shows another computer (CAN-4268).
   * Omitted or `null` collapses to nothing.
   */
  readonly contextRow?: ReactNode;
  /**
   * Test ids default to the desktop sidebar's (`sidebar-account-*`) so the
   * desktop suite survives adoption; a host overrides only what it must.
   */
  readonly testIds?: {
    readonly footer?: string;
    readonly listItem?: string;
    readonly row?: string;
    readonly menu?: string;
    readonly identity?: string;
    readonly avatar?: string;
    readonly initials?: string;
    readonly icon?: string;
    readonly attentionDot?: string;
  };
}

/** Only an http(s) avatar URL is rendered; anything else shows the initial. */
export function isDisplayableAvatarUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

/** Props of the unframed row: everything but the footer framing slot. */
export type SidebarAccountRowProps = Omit<
  SidebarAccountFooterProps,
  'footerBanner' | 'contextRow' | 'className'
>;

/**
 * The bare account row + upward menu, sized to fill whatever slot the host
 * puts it in and adding no framing of its own — for hosts whose slot already
 * draws the divider and padding (the shared sidebar's `footer` slot, the
 * plugins fallback header).
 */
export function SidebarAccountRow({
  identity,
  subtitle,
  subtitleLabel,
  usage = null,
  attention = null,
  railActions,
  menu,
  menuAriaLabel = 'Account',
  signedOutLabel = 'Log in',
  identityTone = 'inherit',
  rowAttributes,
  menuWidth = 'default',
  menuInstantInteractions = false,
  testIds,
}: SidebarAccountRowProps): JSX.Element {
  const displayName = identity.signedIn
    ? identity.name.trim() || identity.email?.trim() || 'Account'
    : identity.name.trim() || signedOutLabel;
  // Literal placement, so the design-system lint can read the menu's width.
  const menuWidthClassName = menuWidth === 'compact' ? 'w-56' : 'w-64';
  const [open, setMenuOpen] = useState(false);
  const menuClosedAtRef = useRef(Number.NEGATIVE_INFINITY);
  const setOpen = (next: boolean): void => {
    if (!next) menuClosedAtRef.current = Date.now();
    setMenuOpen(next);
  };
  // The URL that failed to load, so a later, different URL still renders.
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const usageAccounts = usage?.accounts ?? [];
  const usageCard = useSidebarUsageCard(usageAccounts.length > 0 && !open);
  useSidebarUsageReads(usage, usageCard.open);
  const menuId = useId();
  const labelId = useId();
  const attentionMask = attention
    ? 'sidebar-account-avatar-attention-mask'
    : '';
  // Hosts decide per row whether a selection closes the menu (close-on-select
  // is off), so the closer they get must also hand keyboard focus back to the
  // trigger — Menu only does that on Escape and on its own
  // close-on-select path.
  const closeMenu = (): void => {
    setOpen(false);
    triggerRef.current?.focus();
  };
  const showAvatar =
    identity.signedIn &&
    !!identity.image &&
    failedImage !== identity.image &&
    isDisplayableAvatarUrl(identity.image);
  // A person's name and avatar are private. An `aria-label` would carry a person's name as a recorded attribute, so
  // the trigger takes its name from a hidden label that is blocked for people.
  const usageSummary =
    usageAccounts.length > 0 ? sidebarAccountUsageSummary(usageAccounts) : null;
  const accessibleLabel = identity.signedIn
    ? [displayName, subtitleLabel, usageSummary, attention?.label]
        .filter((part): part is string => !!part)
        .join(', ')
    : null;

  return (
    <div className="relative w-full min-w-0">
      <div
        ref={rowRef}
        className="group/sidebar-item flex w-full items-center gap-0"
      >
        <div
          className="min-w-0 flex-1"
          ref={surfaceRef}
          data-testid={testIds?.listItem ?? 'sidebar-account-list-item'}
          onMouseEnter={usageCard.pointerEnter}
          onMouseLeave={usageCard.pointerLeave}
        >
          <ControlButton
            ref={triggerRef}
            onClick={() => {
              usageCard.close();
              setOpen(!open);
            }}
            onFocus={(event) => {
              if (
                Date.now() - menuClosedAtRef.current >=
                MENU_FOCUS_RETURN_WINDOW_MS
              ) {
                usageCard.focus(event);
              }
            }}
            onBlur={usageCard.blur}
            onKeyDown={usageCard.keyDown}
            data-testid={testIds?.row ?? 'sidebar-account-row'}
            {...rowAttributes}
            aria-expanded={open}
            aria-haspopup="menu"
            aria-controls={open ? menuId : undefined}
            aria-labelledby={accessibleLabel === null ? undefined : labelId}
            aria-label={
              accessibleLabel === null
                ? [signedOutLabel, usageSummary]
                    .filter((part): part is string => !!part)
                    .join(', ')
                : undefined
            }
            presentation="sidebar-nav"
            appearance={{
              height: subtitle || usageAccounts.length > 0 ? 'tall' : 'row',
            }}
          >
            <span className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center fg-secondary">
              {identity.signedIn ? (
                // The mask cuts the attention dot's halo out of the avatar.
                <span className={`flex ${attentionMask}`}>
                  <DisplayAvatar
                    name={displayName}
                    image={showAvatar ? identity.image : null}
                    size="xs"
                    alt={showAvatar ? displayName : ''}
                    testId={
                      showAvatar
                        ? (testIds?.avatar ?? 'sidebar-account-avatar')
                        : (testIds?.initials ?? 'sidebar-account-initials')
                    }
                    onImageError={setFailedImage}
                  />
                </span>
              ) : (
                <PersonIcon
                  size={16}
                  data-testid={testIds?.icon ?? 'sidebar-account-icon'}
                  aria-hidden="true"
                />
              )}
              {identity.signedIn && attention ? (
                <Dot
                  tone={attention.dotTone}
                  data-testid={
                    testIds?.attentionDot ?? 'sidebar-account-attention-dot'
                  }
                  className="pointer-events-none absolute -right-0.5 -top-0.5"
                />
              ) : null}
            </span>
            <span className="flex min-w-0 flex-1 flex-col justify-center">
              <span
                className={`${REPLAY_BLOCK_CLASS} min-w-0 truncate-fade text-s font-normal leading-snug${identityTone === 'inherit' ? '' : ` ${IDENTITY_TONE_CLASS_NAMES[identityTone]}`}`}
                data-testid={testIds?.identity ?? 'sidebar-account-identity'}
                title={displayName}
              >
                {identity.signingIn ? 'Logging in…' : displayName}
              </span>
              {subtitle}
              {usageAccounts.length > 0 ? (
                <SidebarAccountUsageRow accounts={usageAccounts} />
              ) : null}
            </span>
          </ControlButton>
          {accessibleLabel === null ? null : (
            <span id={labelId} hidden className={REPLAY_BLOCK_CLASS}>
              {accessibleLabel}
            </span>
          )}
        </div>
        {railActions === undefined ? null : (
          // The rail's buttons line up 2px in from the edge, in the same
          // column as every sidebar row's controls.
          <span className="flex shrink-0 items-center pr-0.5">
            {railActions}
          </span>
        )}
      </div>
      {usage !== null && usageAccounts.length > 0 ? (
        <HoverCard
          open={usageCard.open}
          anchorRef={surfaceRef}
          placement="above"
          interactive
          onMouseEnter={usageCard.cardPointerEnter}
          onMouseLeave={usageCard.cardPointerLeave}
          elevation="menu"
          surfacePadding="card"
          surfaceWidth="preview-card"
          dataTestId="sidebar-account-usage-hover-card"
          content={
            <SidebarAccountUsageCard
              usage={{
                ...usage,
                onManage: () => {
                  usageCard.close();
                  usage.onManage();
                },
                ...(usage.onReconnect
                  ? {
                      onReconnect: (accountKey: string) => {
                        usageCard.close();
                        usage.onReconnect?.(accountKey);
                      },
                    }
                  : {}),
              }}
              nowMs={usageCard.openedAt}
            />
          }
        />
      ) : null}
      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={rowRef}
        returnFocusRef={triggerRef}
        placement="top-left"
        aria-label={menuAriaLabel}
        data-testid={testIds?.menu ?? 'sidebar-account-menu'}
        className={`pointer-coarse:[&_.canopy-dropdown-menu-item]:min-h-11 ${
          menuInstantInteractions
            ? `sidebar-instant-interactions ${menuWidthClassName}`
            : menuWidthClassName
        }`}
        closeOnSelect={false}
      >
        {menu(closeMenu)}
      </Menu>
    </div>
  );
}

/**
 * Asks the host for usage when the card opens, and when the row shows pool
 * accounts with no share yet: on mount and each time that set changes
 * (CAN-10871). The host decides whether a read is due.
 */
function useSidebarUsageReads(
  usage: SidebarAccountUsage | null | undefined,
  cardOpen: boolean,
): void {
  const latest = useRef(usage);
  useEffect(() => {
    latest.current = usage;
  });
  const withoutUsage = sidebarUsagePoolAccountsWithoutUsage(
    usage?.accounts ?? [],
  );
  useEffect(() => {
    if (withoutUsage !== '') latest.current?.onPoolUsageMissing?.();
  }, [withoutUsage]);
  useEffect(() => {
    if (cardOpen) latest.current?.onOpen?.();
  }, [cardOpen]);
}

interface SidebarUsageCardController {
  readonly open: boolean;
  /** When the card last opened; its relative times are read against it. */
  readonly openedAt: number;
  readonly pointerEnter: () => void;
  readonly pointerLeave: () => void;
  readonly cardPointerEnter: () => void;
  readonly cardPointerLeave: () => void;
  readonly focus: (event: FocusEvent<HTMLButtonElement>) => void;
  readonly blur: () => void;
  readonly keyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  readonly close: () => void;
}

/**
 * Opens the usage card on pointer rest over the account row or keyboard
 * focus on its button, and keeps it while the pointer crosses onto the card.
 * The card is read-only for the keyboard: the button keeps Enter, Space and
 * its menu state, and Escape closes the card. `enabled` false (no accounts,
 * or the menu is open) closes it and keeps it closed.
 */
function useSidebarUsageCard(enabled: boolean): SidebarUsageCardController {
  const [open, setOpen] = useState(false);
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Only the card: a pointer resting on the row must not keep a card that
  // keyboard focus opened once focus has moved on.
  const pointerInCardRef = useRef(false);
  const clearTimer = (): void => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
  };
  const show = (): void => {
    clearTimer();
    if (!enabled) return;
    setOpenedAt(Date.now());
    setOpen(true);
  };
  const close = (): void => {
    clearTimer();
    setOpen(false);
  };
  useEffect(() => {
    if (enabled) return;
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    setOpen(false);
  }, [enabled]);
  useEffect(
    () => (): void => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );
  const shown = open && enabled;
  // The card can close under the pointer (its own buttons, the menu), and
  // then no mouseleave reaches it: a hidden card never holds the pointer.
  useEffect(() => {
    if (!shown) pointerInCardRef.current = false;
  }, [shown]);
  const pointerEnter = (): void => {
    if (!enabled) return;
    clearTimer();
    if (open) return;
    timerRef.current = setTimeout(show, USAGE_CARD_OPEN_DELAY_MS);
  };
  const pointerLeave = (): void => {
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setOpen(false);
    }, USAGE_CARD_CLOSE_GRACE_MS);
  };
  return {
    open: shown,
    openedAt,
    pointerEnter,
    pointerLeave,
    cardPointerEnter: () => {
      pointerInCardRef.current = true;
      pointerEnter();
    },
    cardPointerLeave: () => {
      pointerInCardRef.current = false;
      pointerLeave();
    },
    focus: (event) => {
      if (event.currentTarget.matches(':focus-visible')) show();
    },
    blur: () => {
      // A press on the card's own buttons blurs the account button first;
      // the pointer is over the card then, and the card stays for the click.
      if (!pointerInCardRef.current) close();
    },
    keyDown: (event) => {
      if (event.key === 'Escape' && open) {
        event.stopPropagation();
        close();
      }
    },
    close,
  };
}

/**
 * Desktop's framed account footer: the banner stack above the sidebar divider,
 * then the row. Hosts whose slot already frames the row use
 * {@link SidebarAccountRow} directly.
 */
export function SidebarAccountFooter({
  footerBanner,
  contextRow,
  className,
  ...row
}: SidebarAccountFooterProps): JSX.Element {
  return (
    <div className={`relative w-full min-w-0 px-2 pb-2 ${className ?? ''}`}>
      {/* Banner stack in priority order, owned by the host. The container
          owns all banner spacing: 4px between banners via gap, 8px down to
          the account divider via pb-2. It collapses entirely when no banner
          renders so the divider gap stays unchanged, and the data marker
          lets the desktop scroll area's bottom fade key off a visible
          banner (`.sidebar-scroll-mask`). Rendered even when the host passes
          nothing so that selector stays meaningful. */}
      <div
        className="flex flex-col gap-1 pb-2 pt-px empty:hidden"
        data-sidebar-footer-banners
      >
        {footerBanner}
      </div>
      <Surface
        variant="section"
        boundary="top"
        data-testid={row.testIds?.footer ?? 'sidebar-account-footer'}
        // The desktop's divider style finds the footer by this, not by tag.
        data-sidebar-account-footer=""
        className="-mx-2"
      >
        <div className="px-2 pt-2">
          {contextRow}
          <SidebarAccountRow {...row} />
        </div>
      </Surface>
    </div>
  );
}

export interface SidebarAccountRailActionsProps {
  /** Opens the feedback form. Omitted where the host offers none. */
  readonly onFeedback?: () => void;
  readonly feedbackOpen?: boolean;
  /** Opens settings. Omitted where there are none to open (a guest). */
  readonly onSettings?: () => void;
  /** Settings is open: the host marks the button pressed. */
  readonly settingsOpen?: boolean;
  /** Host `data-*` attributes for Settings (onboarding anchors). */
  readonly settingsAttributes?: Readonly<Record<`data-${string}`, string>>;
}

/**
 * The account row's Feedback and Settings buttons, shared by desktop and web
 * so both draw them at the rail's 28px size, side by side, 2px inside the
 * row. Hosts pass only what the buttons do.
 */
export function SidebarAccountRailActions({
  onFeedback,
  feedbackOpen = false,
  onSettings,
  settingsOpen,
  settingsAttributes,
}: SidebarAccountRailActionsProps): JSX.Element {
  return (
    <>
      {onFeedback ? (
        <RailIconButton
          icon={RaisedHandIcon}
          onClick={onFeedback}
          aria-label="Send feedback"
          aria-haspopup="dialog"
          aria-expanded={feedbackOpen}
          title="Send feedback"
          data-testid="sidebar-account-action-feedback"
        />
      ) : null}
      {onSettings ? (
        <RailIconButton
          icon={SettingsIcon}
          onClick={onSettings}
          aria-label="Settings"
          aria-pressed={settingsOpen}
          title="Settings"
          data-testid="sidebar-account-action-settings"
          {...settingsAttributes}
        />
      ) : null}
    </>
  );
}
