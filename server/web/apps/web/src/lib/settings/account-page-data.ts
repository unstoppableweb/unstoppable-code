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

/** The account Billing tab's membership-dependent reads. */
export interface AccountBillingCoverage {
  orgs: AccountBillingOrg[];
  orgCovered: boolean;
  chrome: BillingChrome | null;
}

/** `/account` → the session identity the Account panel edits. */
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

/** `/account/profile` → the public profile manager's first screen. */
export async function readAccountProfilePageData(
  user: CurrentAccountUser,
): Promise<AccountProfilePageData['data']> {
  return {
    initialSettings: await getPublicProfileSettings(user.id),
    displayName: user.name,
    avatarUrl: user.image ?? null,
  };
}

/** `/account/security`. The brand is the request's, resolved by the caller. */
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

/**
 * `/account/integrations`: the messaging apps (CAN-7606) and webhooks, and a
 * link to Git where GitHub for cloud work is offered. Each section is on
 * only where it is offered; the web page redirects to `/account` when none
 * is, and here that is `forbidden`.
 */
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

/**
 * `/account/git`: GitHub for cloud work. Offered only where this deployment
 * offers Cloud Git; the web page redirects to `/account` otherwise, and here
 * that is `forbidden`.
 */
export function readAccountGitPageData(
  viewer: SettingsViewer,
): SettingsReadOutcome<AccountGitPageData['data']> {
  if (!isCloudGitConnectOffered()) return SETTINGS_FORBIDDEN;
  return settingsReadOk({ userId: viewer.user.externalId });
}

/**
 * The account Billing tab's membership-dependent reads: every organization
 * the viewer belongs to (which one the panel emphasizes is decided
 * client-side from the selected navigation context, never here, CAN-3465),
 * and the billing chrome.
 */
export async function readAccountBillingCoverage(
  user: CurrentAccountUser,
): Promise<AccountBillingCoverage> {
  const memberships = await listOrganizationsForUser({ id: user.id });
  const orgs = memberships.map((membership) => ({
    id: membership.id,
    name: membership.name,
    canManageBilling: canEditOrg(membership.role),
  }));
  // The same chrome the sidebar account menu shows.
  const resolved = await resolveBillingChrome(user);
  // compat: shipped hosts validate the tier-era chrome keys; no plan or trial
  // exists, so they carry their empty values.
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
  // compat: org coverage only chose a subscription plan tile, which no longer
  // exists; shipped hosts still read the field.
  return { orgs, orgCovered: false, chrome };
}

/**
 * `/account/billing`. The web page redirects to `/account` while billing is
 * off for this viewer; here that is `forbidden`.
 */
export async function readAccountBillingPageData(
  viewer: SettingsViewer,
): Promise<SettingsReadOutcome<AccountBillingData>> {
  if (!(await isCanopyBillingEnabledForBrowserUser(settingsFlagUser(viewer)))) {
    return SETTINGS_FORBIDDEN;
  }
  return settingsReadOk({
    ...(await readAccountBillingCoverage(viewer.user)),
    // compat: shipped hosts render AI Credits only when this is true.
    freeAccess: LEGACY_FREE_ACCESS,
  });
}

/**
 * One personal invoice. A malformed or unmatched id is `not_found` (the
 * invoice service validates the `YYYY-MM-DD` shape and returns `null`).
 */
export async function readAccountInvoice(
  user: { id: number },
  invoiceId: string,
): Promise<SettingsReadOutcome<AccountInvoicePageData['data']>> {
  const invoice = await getUserInvoice({ id: user.id }, invoiceId);
  return invoice ? settingsReadOk({ invoice }) : SETTINGS_NOT_FOUND;
}

/**
 * `/account/billing/invoices/[invoiceId]`. The web page redirects back to
 * Billing while billing is off; here that is `forbidden`.
 */
export async function readAccountInvoicePageData(
  viewer: SettingsViewer,
  invoiceId: string,
): Promise<SettingsReadOutcome<AccountInvoicePageData['data']>> {
  if (!(await isCanopyBillingEnabledForBrowserUser(settingsFlagUser(viewer)))) {
    return SETTINGS_FORBIDDEN;
  }
  return readAccountInvoice(viewer.user, invoiceId);
}
