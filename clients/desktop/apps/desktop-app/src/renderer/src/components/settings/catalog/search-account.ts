import type { DesktopSettingsSearchEntry } from './types';

/**
 * Search entries for the Account, Public profile and Billing tabs (hosted
 * account pages). `scrollTo` names the row's control, or the row itself
 * where the control changes with the row's state.
 */
export const ACCOUNT_SEARCH_ENTRIES: readonly DesktopSettingsSearchEntry[] = [
  {
    id: 'profile-photo',
    label: 'Photo',
    tabId: 'account',
    keywords: 'Profile avatar picture image',
    scrollTo: 'profile-avatar-edit',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'profile-name',
    label: 'Name',
    tabId: 'account',
    keywords: 'Profile display name',
    scrollTo: 'profile-name-input',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'profile-email',
    label: 'Email',
    tabId: 'account',
    keywords: 'Profile address mail',
    scrollTo: 'account-email',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'profile-cloud-account',
    label: 'Switch account',
    tabId: 'account',
    keywords:
      'Profile log in sign in login change account api key cloud account this computer',
    // The account's own region of the page: the section inside it is a
    // button, with no id, for an idle signed-in account.
    scrollTo: 'account-device-settings-account',
  },
  {
    id: 'security-password',
    label: 'Password',
    tabId: 'account',
    keywords: 'Login sign-in security email credentials change password',
    scrollTo: 'account-password-button',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'connections-link-google',
    label: 'Google',
    tabId: 'account',
    keywords: 'Login sign-in security sso oauth login link',
    scrollTo: 'account-sign-in-google',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'connections-link-github',
    label: 'GitHub',
    tabId: 'account',
    keywords: 'Login sign-in security sso oauth login link',
    scrollTo: 'account-sign-in-github',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'account-two-factor',
    label: 'Two-factor authentication',
    tabId: 'account',
    keywords: 'Login sign-in security 2fa authenticator app backup codes',
    scrollTo: 'account-two-factor-row',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'account-api-keys',
    label: 'API keys',
    tabId: 'account',
    keywords: 'Login sign-in security api keys create key token',
    scrollTo: 'account-api-keys',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'profile-publish',
    label: 'Publish profile',
    tabId: 'public-profile',
    keywords: 'Profile public hidden visible',
    scrollTo: 'public-profile-enabled-toggle',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'profile-username',
    label: 'Username',
    tabId: 'public-profile',
    keywords: 'Profile handle claim',
    scrollTo: 'public-profile-username-input',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'profile-edit',
    label: 'Edit profile',
    tabId: 'public-profile',
    keywords: 'Profile bio links featured work add work view public profile',
    // The Bio field: the profile's content starts there.
    // The bio shows once a username is claimed: land on the username.
    scrollTo: 'public-profile-username-input',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'profile-stat-savings',
    label: 'Cost & subscription savings',
    tabId: 'public-profile',
    keywords: 'Shown on your profile stats',
    // Shown once a username is claimed: land on the username.
    scrollTo: 'public-profile-username-input',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'profile-stat-heatmap',
    label: 'Activity heatmap',
    tabId: 'public-profile',
    keywords: 'Shown on your profile stats contributions',
    // Shown once a username is claimed: land on the username.
    scrollTo: 'public-profile-username-input',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'profile-personal-projects',
    label: 'Personal projects',
    tabId: 'public-profile',
    keywords:
      'Shown on your profile show my personal projects on the web what is sent remove from web',
    scrollTo: 'personal-catalog-row',
    shown: (facts) => facts.hostedAccount && facts.orgProjects,
  },
  {
    id: 'billing-balance',
    label: 'AI Credits',
    tabId: 'billing',
    keywords: 'balance buy credits used in the last 30 days',
    scrollTo: 'billing-balance-row',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'billing-top-up',
    label: 'Automatic top-up',
    tabId: 'billing',
    keywords: 'AI Credits auto top-up manage automatic top-up',
    scrollTo: 'credits-auto-top-up',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'agents-usage-limit',
    label: 'When a usage limit is reached',
    tabId: 'billing',
    keywords: 'AI Credits quota rate limit routing fallback',
    scrollTo: 'settings-usage-limit-routing-select',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'billing-payment-method',
    label: 'Payment method',
    tabId: 'billing',
    keywords: 'Payment methods credit card visa add card',
    scrollTo: 'billing-payment-method',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'billing-routing-estimate',
    label: 'Model routing estimate',
    tabId: 'models',
    keywords: 'routing backtest savings estimate',
    scrollTo: 'routing-backtest-card',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'billing-invoices',
    label: 'Invoices',
    tabId: 'billing',
    keywords: 'billing invoices receipts documents load more',
    scrollTo: 'billing-invoices',
    shown: (facts) => facts.hostedAccount,
  },
  {
    id: 'billing-credit-activity',
    label: 'Credit history',
    tabId: 'billing',
    keywords: 'billing history credits usage activity transactions',
    scrollTo: 'billing-credit-history-open',
    shown: (facts) => facts.hostedAccount,
  },
];
