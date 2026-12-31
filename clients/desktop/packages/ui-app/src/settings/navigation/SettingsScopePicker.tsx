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

function organizationLabel(organization: {
  readonly name: string;
  readonly isPersonal: boolean;
}): string {
  return organization.isPersonal ? 'Personal' : organization.name;
}
const CREATE_ORGANIZATION_PATH = `${ORGANIZATIONS_PATH}?create=1`;

export interface SettingsScopePickerProps {
  readonly model: SettingsNavModel;
  readonly currentPath: string;
  readonly onNavigate: (href: string) => void;
  readonly combined?: boolean;
  readonly failureLabel?: string;
  readonly testIdPrefix: string;
  readonly maskClassName?: string;
}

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
  const titleClassName =
    scope.kind === 'account' ? blockClassName : maskClassName;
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
        <div className="-mx-2">
          <ListRow
            ref={triggerRef}
            size="lg"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            aria-haspopup="menu"
            aria-controls={open ? menuId : undefined}
            aria-label={
              title.trim() === '' ? 'Loading organization' : undefined
            }
            data-settings-control="picker"
            data-testid={`${testIdPrefix}scope-picker`}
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
        </div>
        <Menu
          id={menuId}
          open={open}
          onOpenChange={setOpen}
          anchorRef={anchorRef}
          returnFocusRef={triggerRef}
          placement="bottom-left"
          aria-label={combined ? 'Switch organization' : 'Switch settings'}
          data-testid={`${testIdPrefix}scope-menu`}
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
                    aria-describedby={combined ? switchNoteId : undefined}
                    data-testid={`${testIdPrefix}scope-option-${organization.id}`}
                    onClick={() => {
                      if (combined) switchApp(organization);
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
