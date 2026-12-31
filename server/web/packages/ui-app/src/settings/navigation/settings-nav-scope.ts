import type {
  AccountSettingsNavFlags,
  SettingsNavModel,
  SettingsNavOrganizationScope,
  SettingsOrganizationRole,
} from '@canopy/protocol/settings';
import { canEditOrg } from '@canopy/protocol/settings/organization-permissions';
import { organizationSettingsSubtabHref } from './organization-nav-items';
import { parseSettingsPathname } from './settings-path';

export type SettingsNavScope =
  | { readonly kind: 'account' }
  | {
      readonly kind: 'organization';
      readonly organizationId: string;
      readonly name: string;
      readonly logoUrl: string | null;
      readonly role: SettingsOrganizationRole | null;
      readonly isPersonal: boolean;
    };

export function currentSettingsNavScope(
  model: SettingsNavModel,
): SettingsNavScope {
  const organization = model.organization;
  if (organization === null) return { kind: 'account' };
  const membership = model.organizations?.find(
    (candidate) => candidate.id === organization.id,
  );
  return {
    kind: 'organization',
    organizationId: organization.id,
    name: organization.name,
    logoUrl: organization.logoUrl ?? membership?.logoUrl ?? null,
    role: organization.viewerRole ?? membership?.role ?? null,
    isPersonal: organization.isPersonal ?? membership?.isPersonal ?? false,
  };
}

function personalOrganizationScope(
  model: SettingsNavModel,
  personalOrganizationId: string | null,
): SettingsNavOrganizationScope | null {
  const membership = model.organizations?.find(
    (organization) => organization.isPersonal,
  );
  if (membership !== undefined) return membership;
  if (personalOrganizationId === null) return null;
  return {
    id: personalOrganizationId,
    name: 'Personal',
    logoUrl: null,
    role: 'OWNER',
    isPersonal: true,
  };
}

export function settingsNavScopeOrganizations(
  model: SettingsNavModel,
  includePersonal = false,
  personalOrganizationId: string | null = null,
): readonly SettingsNavOrganizationScope[] {
  const memberships = model.organizations ?? [];
  const others = memberships.filter((organization) => !organization.isPersonal);
  const personal = includePersonal
    ? personalOrganizationScope(model, personalOrganizationId)
    : null;
  const listed = personal === null ? others : [personal, ...others];
  const scope = currentSettingsNavScope(model);
  if (
    scope.kind === 'organization' &&
    (includePersonal || !scope.isPersonal) &&
    scope.role !== null &&
    !listed.some((organization) => organization.id === scope.organizationId)
  ) {
    return [
      ...listed,
      {
        id: scope.organizationId,
        name: scope.name,
        logoUrl: scope.logoUrl,
        role: scope.role,
        isPersonal: scope.isPersonal,
      },
    ];
  }
  return listed;
}

export function accountScopeHref(
  currentPath: string,
  account: AccountSettingsNavFlags,
): string {
  const route = parseSettingsPathname(currentPath);
  if (route?.scope === 'organization' && route.page === 'settings') {
    if (route.subtab === 'billing' && account.billingEnabled)
      return '/account/billing';
    if (route.subtab === 'integrations' && account.integrationsEnabled)
      return '/account/integrations';
  }
  return '/account';
}

export function organizationScopeHref(
  currentPath: string,
  organization: Pick<
    SettingsNavOrganizationScope,
    'id' | 'role' | 'isPersonal'
  >,
  accountBillingEnabled = false,
): string {
  const route = parseSettingsPathname(currentPath);
  if (organization.isPersonal)
    return accountBillingEnabled &&
      route?.scope === 'organization' &&
      route.page === 'settings' &&
      route.subtab === 'billing'
      ? '/account/billing'
      : '/account';
  const manages = canEditOrg(organization.role);
  if (route?.scope === 'account' && manages) {
    if (route.page === 'billing')
      return organizationSettingsSubtabHref(organization.id, 'billing');
    if (route.page === 'integrations')
      return organizationSettingsSubtabHref(organization.id, 'integrations');
  }
  if (route?.scope === 'organization') {
    if (route.page === 'members' || route.page === 'groups') {
      return route.page === 'members'
        ? `/organization/${organization.id}/members`
        : `/organization/${organization.id}/teams`;
    }
    if (route.page === 'settings' && (manages || route.subtab === 'usage'))
      return organizationSettingsSubtabHref(
        organization.id,
        route.subtab ?? 'general',
      );
  }
  return manages
    ? organizationSettingsSubtabHref(organization.id, 'general')
    : `/organization/${organization.id}/members`;
}
