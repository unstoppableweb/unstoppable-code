import 'server-only';
import type {
  AccountAccountPageData,
  AccountBillingOrg,
  AccountBillingPageData,
  AccountGitPageData,
  AccountIntegrationsPageData,
  AccountInvoicePageData,
  AccountProfilePageData,
  AccountSecurityPageData,
  BillingChrome,
} from '@canopy/protocol/settings';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import { browserSocialProviders } from '@/lib/auth/social-providers';
import { isCloudGitConnectOffered } from '@/lib/cloud/cloud-git-enabled';
import { slackOffered } from '@/lib/slack/link/offered';
import { discordOffered } from '@/lib/discord/offered';
import { telegramOffered } from '@/lib/telegram/settings';
import { webhookOffered } from '@/lib/messaging-channels/webhook/offered';
import { messagingChannelsOffered } from '@/lib/settings/messaging-channels-offered';
import { isEmailPasswordAuthEnabledForBrowserUser } from '@/lib/feature-flags/email-password-auth';
import { getPublicProfileSettings } from '@/lib/profile/public-profile-settings-service';
import { listOrganizationsForUser } from '@/lib/teams/team-service';
import { canEditOrg } from '@/lib/teams/team-permissions';
import {
  LEGACY_ENTITLEMENT_SOURCE,
  LEGACY_FREE_ACCESS,
  LEGACY_PLAN,
  LEGACY_TRIAL,
} from '@/lib/billing/legacy-wire-constants';
import { resolveBillingChrome } from '@/lib/billing/billing-chrome';
import { getUserInvoice } from '@/lib/billing/invoice-service';
import {
  SETTINGS_FORBIDDEN,
  SETTINGS_NOT_FOUND,
  settingsFlagUser,
  settingsReadOk,
  type SettingsReadOutcome,
  type SettingsViewer,
} from './page-data-outcome';

type AccountBillingData = AccountBillingPageData['data'];

export interface AccountBillingCoverage {
  orgs: AccountBillingOrg[];
  orgCovered: boolean;
  chrome: BillingChrome | null;
}

export function readAccountIdentityPageData(
  user: CurrentAccountUser,
): AccountAccountPageData['data'] {
  return {
    initialName: user.name,
    initialImage: user.image ?? null,
    role: user.role,
    email: user.email,
  };
}

export async function readAccountProfilePageData(
  user: CurrentAccountUser,
): Promise<AccountProfilePageData['data']> {
  return {
    initialSettings: await getPublicProfileSettings(user.id),
    displayName: user.name,
    avatarUrl: user.image ?? null,
  };
}

export async function readAccountSecurityPageData(
  viewer: SettingsViewer,
  brandDisplayName: string,
): Promise<AccountSecurityPageData['data']> {
  return {
    brandDisplayName,
    emailPasswordAuthEnabled: await isEmailPasswordAuthEnabledForBrowserUser(
      settingsFlagUser(viewer),
    ),
    linkableProviders: browserSocialProviders(),
  };
}

export async function readAccountIntegrationsPageData(
  viewer: SettingsViewer,
): Promise<SettingsReadOutcome<AccountIntegrationsPageData['data']>> {
  const githubCloud = isCloudGitConnectOffered();
  const flagUser = {
    ...settingsFlagUser(viewer),
    isAnonymous: viewer.user.isAnonymous,
  };
  const [slack, telegram, webhook, discord] = await Promise.all([
    slackOffered(flagUser),
    telegramOffered(flagUser),
    webhookOffered(flagUser),
    discordOffered(flagUser),
  ]);
  if (!githubCloud && !slack && !telegram && !webhook && !discord) {
    return SETTINGS_FORBIDDEN;
  }
  return settingsReadOk({
    userId: viewer.user.externalId,
    githubCloud,
    gitPage: true,
    slack,
    messagingChannels: messagingChannelsOffered({
      slack,
      telegram,
      webhook,
      discord,
    }),
  });
}

export function readAccountGitPageData(
  viewer: SettingsViewer,
): SettingsReadOutcome<AccountGitPageData['data']> {
  if (!isCloudGitConnectOffered()) return SETTINGS_FORBIDDEN;
  return settingsReadOk({ userId: viewer.user.externalId });
}

export async function readAccountBillingCoverage(
  user: CurrentAccountUser,
): Promise<AccountBillingCoverage> {
  const memberships = await listOrganizationsForUser({ id: user.id });
  const orgs = memberships.map((membership) => ({
    id: membership.id,
    name: membership.name,
    canManageBilling: canEditOrg(membership.role),
  }));
  const resolved = await resolveBillingChrome(user);
  const chrome: BillingChrome | null =
    resolved === null
      ? null
      : {
          hasPaymentMethod: resolved.hasPaymentMethod,
          planDisplayName: LEGACY_PLAN,
          planKey: LEGACY_PLAN,
          trial: LEGACY_TRIAL,
          source: LEGACY_ENTITLEMENT_SOURCE,
          displayPlan: null,
          billingPresentation: null,
          pendingCancellation: null,
          freeAccess: LEGACY_FREE_ACCESS,
        };
  return { orgs, orgCovered: false, chrome };
}

export async function readAccountBillingPageData(
  viewer: SettingsViewer,
): Promise<SettingsReadOutcome<AccountBillingData>> {
  if (!(await isCanopyBillingEnabledForBrowserUser(settingsFlagUser(viewer)))) {
    return SETTINGS_FORBIDDEN;
  }
  return settingsReadOk({
    ...(await readAccountBillingCoverage(viewer.user)),
    freeAccess: LEGACY_FREE_ACCESS,
  });
}

export async function readAccountInvoice(
  user: { id: number },
  invoiceId: string,
): Promise<SettingsReadOutcome<AccountInvoicePageData['data']>> {
  const invoice = await getUserInvoice({ id: user.id }, invoiceId);
  return invoice ? settingsReadOk({ invoice }) : SETTINGS_NOT_FOUND;
}

export async function readAccountInvoicePageData(
  viewer: SettingsViewer,
  invoiceId: string,
): Promise<SettingsReadOutcome<AccountInvoicePageData['data']>> {
  if (!(await isCanopyBillingEnabledForBrowserUser(settingsFlagUser(viewer)))) {
    return SETTINGS_FORBIDDEN;
  }
  return readAccountInvoice(viewer.user, invoiceId);
}
