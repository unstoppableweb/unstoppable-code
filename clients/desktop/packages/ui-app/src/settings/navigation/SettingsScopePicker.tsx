'use client';

import { useId, useMemo, useRef, useState, type JSX } from 'react';
import {
  ListRow,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  MenuItemTrailing,
  MenuLabel,
  Menu,
} from '@canopy/ui-shared/components';
import {
  BuildingIcon,
  CheckIcon,
  ChevronsUpDown,
  Plus,
} from '@canopy/ui-shared/icons/AppIcons';
import type {
  SettingsNavModel,
  SettingsNavOrganizationScope,
} from '@canopy/protocol/settings';
import {
  useSettingsBrand,
  useSettingsPrivacy,
  useSettingsWorkspaceContext,
} from '../host/settings-host';
import { useResourceContext } from '../../capability/ResourceContext';
import { MemberAvatar } from '../organization/MemberAvatar';
import { OrganizationLogo } from '../organization/OrganizationLogo';
import { ROLE_LABEL } from '../organization/team-role-label';
import {
  accountScopeHref,
  currentSettingsNavScope,
  organizationScopeHref,
  settingsNavScopeOrganizations,
} from './settings-nav-scope';
import { parseSettingsPathname } from './settings-path';

const ORGANIZATIONS_PATH = '/organization';

/**
 * The Personal organization goes by "Personal", as in the app's switcher,
 * whatever name it was stored with.
 */
function organizationLabel(organization: {
  readonly name: string;
  readonly isPersonal: boolean;
}): string {
  return organization.isPersonal ? 'Personal' : organization.name;
}
const CREATE_ORGANIZATION_PATH = `${ORGANIZATIONS_PATH}?create=1`;

export interface SettingsScopePickerProps {
  readonly model: SettingsNavModel;
  /** The current settings path with its query, e.g. `/account/billing`. */
  readonly currentPath: string;
  /** Opens a settings path in the host (router push). */
  readonly onNavigate: (href: string) => void;
  /**
   * The combined rail (You above, the organization below): the picker heads
   * the organization only, and choosing one also switches the app to it.
   * Otherwise it switches the rail between the account and an organization.
   */
  readonly combined?: boolean;
  /**
   * Why the combined rail's organization could not be read ("Offline"),
   * shown where its role would be (`settingsRailFailureLabel`).
   */
  readonly failureLabel?: string;
  /** Test-id prefix shared with the rail rows. */
  readonly testIdPrefix: string;
  /**
   * Session-replay mask for user-authored organization names (desktop). The
   * account scope shows a person's name, which takes the host's block class.
   */
  readonly maskClassName?: string;
}

/**
 * The top of the settings rail: which scope the rows below belong to, your
 * account or one organization, with a menu to switch. Switching keeps the
 * page when both scopes have it (AI Credits, Integrations) and otherwise opens
 * the scope's first page. The menu also leads to the full Organizations list
 * and to creating an organization. In the combined rail it heads the
 * organization only and acts as the app's switcher: choosing an organization
 * (Personal included) opens it and switches the app to it.
 */
export function SettingsScopePicker({
  model,
  currentPath,
  onNavigate,
  combined = false,
  failureLabel,
  testIdPrefix,
  maskClassName = '',
}: SettingsScopePickerProps): JSX.Element {
  const [open, setOpen] = useState(false);
  // The app's switch can be dropped (the organization never listed), and the
  // route already shows it, so say the app stayed where it was.
  const [switchFailed, setSwitchFailed] = useState(false);
  const blockClassName = useSettingsPrivacy().blockClassName;
  const brandName = useSettingsBrand().displayName;
  const workspace = useSettingsWorkspaceContext();
  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const switchNoteId = useId();
  const scope = currentSettingsNavScope(model);
  const { personalOrganizationId } = useResourceContext();
  const organizations = useMemo(
    () =>
      settingsNavScopeOrganizations(model, combined, personalOrganizationId),
    [model, combined, personalOrganizationId],
  );
  const viewerName =
    model.viewer?.name?.trim() || model.viewer?.email || 'Personal account';
  const onListPage = currentPath.split(/[?#]/, 1)[0] === ORGANIZATIONS_PATH;
  const route = parseSettingsPathname(currentPath);
  // The combined rail heads the active organization on any page, so choosing
  // it from a You page still opens it.
  const routeOrganizationId =
    route?.scope === 'organization' ? route.organizationId : null;

  const go = (href: string): void => {
    setOpen(false);
    onNavigate(href);
  };

  const title =
    scope.kind === 'account'
      ? viewerName
      : organizationLabel({ name: scope.name, isPersonal: scope.isPersonal });
  // A person's name or email is blocked in replay, and is not repeated in a
  // title attribute, which replay records unmasked.
  const titleClassName =
    scope.kind === 'account' ? blockClassName : maskClassName;
  // A blank line holds the heading's height until the role is known.
  const subtitle = combined
    ? (failureLabel ??
      (scope.kind === 'organization' && scope.role !== null
        ? ROLE_LABEL[scope.role]
        : '\u00a0'))
    : scope.kind === 'account'
      ? 'Personal account'
      : scope.isPersonal
        ? 'Your activity and usage'
        : scope.role === null
          ? 'Organization'
          : `Organization · ${ROLE_LABEL[scope.role]}`;
  // The combined rail's picker is the app's switcher, so choosing here
  // switches the app too. Browsing an organization any other way never does.
  const switchApp = (organization: SettingsNavOrganizationScope): void => {
    setSwitchFailed(false);
    const context = workspace.workspaceContext;
    if (organization.isPersonal) {
      if (context.kind !== 'personal') workspace.selectPersonal();
      return;
    }
    const active =
      context.kind === 'organization' &&
      context.organizationId === organization.id;
    if (!active)
      workspace.selectOrganization(organization.id, (selected) => {
        if (!selected) setSwitchFailed(true);
      });
  };

  return (
    <div className="pt-2">
      <div ref={anchorRef} className="relative">
        <ListRow
          ref={triggerRef}
          size="lg"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          aria-haspopup="menu"
          aria-controls={open ? menuId : undefined}
          // The stand-in has no name until the organization is known.
          aria-label={title.trim() === '' ? 'Loading organization' : undefined}
          data-settings-control="picker"
          data-testid={`${testIdPrefix}scope-picker`}
          // The avatar and the arrows centre on the two lines.
          icon={
            <span className="flex h-9.5 items-center">
              {scope.kind === 'account' ? (
                <MemberAvatar
                  name={viewerName}
                  image={model.viewer?.image ?? null}
                  size="md"
                />
              ) : (
                <OrganizationLogo
                  name={scope.name}
                  logoUrl={scope.logoUrl}
                  size="md"
                />
              )}
            </span>
          }
          trailing={
            <span className="flex h-9.5 items-center self-start">
              <ChevronsUpDown
                size={14}
                aria-hidden="true"
                className="fg-tertiary"
              />
            </span>
          }
          description={subtitle}
        >
          <span
            className={`font-medium ${titleClassName}`}
            title={scope.kind === 'account' ? undefined : title}
            data-testid={`${testIdPrefix}scope-title`}
          >
            {title}
          </span>
        </ListRow>
        <Menu
          id={menuId}
          open={open}
          onOpenChange={setOpen}
          anchorRef={anchorRef}
          returnFocusRef={triggerRef}
          placement="bottom-left"
          aria-label={combined ? 'Switch organization' : 'Switch settings'}
          data-testid={`${testIdPrefix}scope-menu`}
          // The menu spans the trigger, as wide as the rail's rows.
          className="w-[var(--floating-menu-anchor-width)] min-w-60 pointer-coarse:[&_.canopy-dropdown-menu-item]:min-h-11"
        >
          {combined ? null : (
            <MenuItem
              role="menuitemradio"
              aria-checked={scope.kind === 'account' && !onListPage}
              data-testid={`${testIdPrefix}scope-option-account`}
              onClick={() => go(accountScopeHref(currentPath, model.account))}
            >
              <MenuItemIcon>
                <MemberAvatar
                  name={viewerName}
                  image={model.viewer?.image ?? null}
                  size="xs"
                />
              </MenuItemIcon>
              <span className="min-w-0 flex-1 truncate">Personal account</span>
              {scope.kind === 'account' && !onListPage ? (
                <CheckIcon size={16} aria-hidden="true" className="shrink-0" />
              ) : null}
            </MenuItem>
          )}
          {organizations.length > 0 ? (
            <>
              {combined ? null : <MenuDivider />}
              <MenuLabel>Organizations</MenuLabel>
              {organizations.map((organization) => {
                const selected =
                  scope.kind === 'organization' &&
                  scope.organizationId === organization.id;
                return (
                  <MenuItem
                    key={organization.id}
                    role="menuitemradio"
                    aria-checked={selected}
                    // Arrow keys skip the footnote, so each choice carries it.
                    aria-describedby={combined ? switchNoteId : undefined}
                    data-testid={`${testIdPrefix}scope-option-${organization.id}`}
                    onClick={() => {
                      if (combined) switchApp(organization);
                      // Personal shows its rows below whatever page isn't
                      // another organization's, so choosing it keeps that page.
                      if (
                        combined
                          ? routeOrganizationId === organization.id ||
                            (organization.isPersonal &&
                              routeOrganizationId === null)
                          : selected
                      ) {
                        setOpen(false);
                        return;
                      }
                      go(
                        organizationScopeHref(
                          currentPath,
                          organization,
                          model.account.billingEnabled,
                        ),
                      );
                    }}
                  >
                    <MenuItemIcon>
                      {organization.logoUrl ? (
                        <OrganizationLogo
                          name={organization.name}
                          logoUrl={organization.logoUrl}
                          size="xs"
                        />
                      ) : (
                        <BuildingIcon size="xl" />
                      )}
                    </MenuItemIcon>
                    <span
                      className={`min-w-0 flex-1 truncate ${organization.isPersonal ? '' : maskClassName}`}
                    >
                      {organizationLabel(organization)}
                    </span>
                    <MenuItemTrailing>
                      {ROLE_LABEL[organization.role]}
                    </MenuItemTrailing>
                    {/* Every row keeps the check's slot, so role tags line up. */}
                    <span className="flex size-4 shrink-0">
                      {selected ? (
                        <CheckIcon size={16} aria-hidden="true" />
                      ) : null}
                    </span>
                  </MenuItem>
                );
              })}
              {combined ? (
                <MenuLabel id={switchNoteId} className="whitespace-normal!">
                  Switches {brandName} to this organization.
                </MenuLabel>
              ) : null}
            </>
          ) : null}
          <MenuDivider />
          <MenuItem
            role="menuitemradio"
            aria-checked={onListPage}
            data-testid={`${testIdPrefix}scope-all-organizations`}
            onClick={() => go(ORGANIZATIONS_PATH)}
          >
            <MenuItemIcon>
              <BuildingIcon size="xl" />
            </MenuItemIcon>
            <span className="min-w-0 flex-1 truncate">All organizations</span>
            {onListPage ? (
              <CheckIcon size={16} aria-hidden="true" className="shrink-0" />
            ) : null}
          </MenuItem>
          <MenuItem
            data-testid={`${testIdPrefix}scope-create-organization`}
            onClick={() => go(CREATE_ORGANIZATION_PATH)}
          >
            <MenuItemIcon>
              <Plus size="xl" />
            </MenuItemIcon>
            Create an organization
          </MenuItem>
        </Menu>
      </div>
      {/* Outside the anchor, so the menu still opens right under the button. */}
      {combined && switchFailed ? (
        <p
          className="px-2 pt-1 text-xs text-pretty fg-tertiary"
          data-testid={`${testIdPrefix}scope-switch-failed`}
        >
          Couldn't switch {brandName} to this organization.
        </p>
      ) : null}
    </div>
  );
}
