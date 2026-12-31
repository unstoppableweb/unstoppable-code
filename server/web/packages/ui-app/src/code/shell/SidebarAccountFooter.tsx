'use client';

import { Dot, type DotTone } from '@canopy/ui-shared/primitives/Badge';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  ActionMenuShortcut,
  ControlButton,
  DisplayAvatar,
  Menu,
  MenuItem,
  MenuItemIcon,
  MenuLinkItem,
  Surface,
} from '@canopy/ui-shared/components';
import {
  PersonIcon,
  RaisedHandIcon,
  SettingsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { routeAnchorClick } from './sidebar-anchor';
import { SidebarAccountUsageRow } from './SidebarAccountUsage';
import {
  sidebarUsagePoolAccountsWithoutUsage,
  sidebarUsageGroups,
  type SidebarAccountUsage,
} from './sidebar-account-usage';

export interface SidebarAccountIdentity {
  readonly name: string;
  readonly email?: string | null;
  readonly image?: string | null;
  readonly signedIn: boolean;
  readonly signingIn?: boolean;
}

export type SidebarAccountIdentityTone = 'inherit' | 'warning' | 'destructive';

const IDENTITY_TONE_CLASS_NAMES: Record<SidebarAccountIdentityTone, string> = {
  inherit: '',
  warning: 'fg-warning',
  destructive: 'fg-destructive',
};

export interface SidebarAccountAttention {
  readonly dotTone: DotTone;
  readonly label: string;
}

export interface SidebarAccountFooterProps {
  readonly identity: SidebarAccountIdentity;
  readonly subtitle?: ReactNode;
  readonly subtitleLabel?: string;
  readonly usage?: SidebarAccountUsage | null;
  readonly attention?: SidebarAccountAttention | null;
  readonly railActions?: ReactNode;
  readonly menu: (close: () => void) => ReactNode;
  readonly menuAriaLabel?: string;
  readonly signedOutLabel?: string;
  readonly identityTone?: SidebarAccountIdentityTone;
  readonly rowAttributes?: Readonly<Record<`data-${string}`, string>>;
  readonly menuWidth?: 'default' | 'compact';
  readonly menuInstantInteractions?: boolean;
  readonly className?: string;
  readonly footerBanner?: ReactNode;
  readonly contextRow?: ReactNode;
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

function isDisplayableAvatarUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

export type SidebarAccountRowProps = Omit<
  SidebarAccountFooterProps,
  'footerBanner' | 'contextRow' | 'className'
>;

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
  menuWidth = 'compact',
  menuInstantInteractions = false,
  testIds,
}: SidebarAccountRowProps): JSX.Element {
  const displayName = identity.signedIn
    ? identity.name.trim() || identity.email?.trim() || 'Account'
    : identity.name.trim() || signedOutLabel;
  const menuWidthClassName = menuWidth === 'compact' ? 'w-56' : 'w-64';
  const [panel, setPanel] = useState<'account' | { usageKey: string } | null>(
    null,
  );
  const open = panel === 'account';
  const usageKey = panel && panel !== 'account' ? panel.usageKey : null;
  const groups = sidebarUsageGroups(usage?.accounts ?? []);
  if (usageKey !== null && !groups.some((group) => group.key === usageKey)) {
    setPanel(null);
  }
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useMissingPoolUsage(usage);
  const menuId = useId();
  const labelId = useId();
  const attentionMask = attention
    ? 'sidebar-account-avatar-attention-mask'
    : '';
  const closeMenu = (): void => {
    setPanel(null);
    triggerRef.current?.focus();
  };
  const showAvatar =
    identity.signedIn &&
    !!identity.image &&
    failedImage !== identity.image &&
    isDisplayableAvatarUrl(identity.image);
  const accessibleLabel = identity.signedIn
    ? [displayName, subtitleLabel, attention?.label]
        .filter((part): part is string => !!part)
        .join(', ')
    : null;

  return (
    <div className="relative w-full min-w-0">
      <div
        ref={rowRef}
        data-sidebar-account-controls-open={panel !== null || undefined}
        className="group/sidebar-item flex w-full items-center gap-0"
      >
        <div
          className="min-w-0 flex-1"
          data-testid={testIds?.listItem ?? 'sidebar-account-list-item'}
        >
          <ControlButton
            ref={triggerRef}
            onClick={() => setPanel(open ? null : 'account')}
            data-testid={testIds?.row ?? 'sidebar-account-row'}
            {...rowAttributes}
            aria-expanded={open}
            aria-haspopup="menu"
            aria-controls={open ? menuId : undefined}
            aria-labelledby={accessibleLabel === null ? undefined : labelId}
            aria-label={accessibleLabel === null ? signedOutLabel : undefined}
            presentation="sidebar-nav"
            appearance={{ height: subtitle ? 'tall' : 'row' }}
          >
            <span className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center fg-secondary">
              {identity.signedIn ? (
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
            </span>
          </ControlButton>
          {accessibleLabel === null ? null : (
            <span id={labelId} hidden className={REPLAY_BLOCK_CLASS}>
              {accessibleLabel}
            </span>
          )}
        </div>
        {usage && groups.length > 0 ? (
          <SidebarAccountUsageRow
            usage={usage}
            groups={groups}
            rowRef={rowRef}
            openKey={usageKey}
            suppressTooltips={panel !== null}
            onOpenChange={(key) =>
              setPanel(key === null ? null : { usageKey: key })
            }
          />
        ) : null}
        {railActions === undefined ? null : (
          <span className="flex shrink-0 items-center pr-0.5">
            {railActions}
          </span>
        )}
      </div>
      <Menu
        id={menuId}
        open={open}
        onOpenChange={(next) => setPanel(next ? 'account' : null)}
        anchorRef={triggerRef}
        outsidePressClickThroughRef={rowRef}
        placement="top-left"
        aria-label={menuAriaLabel}
        data-testid={testIds?.menu ?? 'sidebar-account-menu'}
        sizing="custom"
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

function useMissingPoolUsage(
  usage: SidebarAccountUsage | null | undefined,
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
}

export function SidebarAccountFooter({
  footerBanner,
  contextRow,
  className,
  ...row
}: SidebarAccountFooterProps): JSX.Element {
  return (
    <div className={`relative w-full min-w-0 px-2 pb-2 ${className ?? ''}`}>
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

export interface SidebarAccountMenuActionsProps {
  readonly onClose: () => void;
  readonly settings:
    | {
        readonly onOpen: () => void;
        readonly selected: boolean;
        readonly shortcut: string;
      }
    | { readonly href: string; readonly onNavigate: (href: string) => void };
  readonly onFeedback?: () => void;
}

export function SidebarAccountMenuActions({
  onClose,
  settings,
  onFeedback,
}: SidebarAccountMenuActionsProps): JSX.Element {
  const settingsLabel = (
    <>
      <MenuItemIcon>
        <SettingsIcon aria-hidden="true" />
      </MenuItemIcon>
      Settings
    </>
  );
  return (
    <>
      {onFeedback ? (
        <MenuItem
          onClick={() => {
            onClose();
            onFeedback();
          }}
          aria-haspopup="dialog"
          data-testid="sidebar-account-menu-item-feedback"
        >
          <MenuItemIcon>
            <RaisedHandIcon aria-hidden="true" />
          </MenuItemIcon>
          Send feedback
        </MenuItem>
      ) : null}
      {'href' in settings ? (
        <MenuLinkItem
          href={settings.href}
          onClick={(event) => {
            onClose();
            routeAnchorClick(event, settings.href, settings.onNavigate);
          }}
          data-testid="sidebar-account-menu-item-settings"
        >
          {settingsLabel}
        </MenuLinkItem>
      ) : (
        <MenuItem
          onClick={() => {
            onClose();
            settings.onOpen();
          }}
          selected={settings.selected}
          aria-label="Settings"
          data-onboarding-anchor="sidebar-settings"
          data-testid="sidebar-account-menu-item-settings"
        >
          {settingsLabel}
          <ActionMenuShortcut shortcut={settings.shortcut} />
        </MenuItem>
      )}
    </>
  );
}
