export const ACCOUNT_PROXY_SETTINGS_REFERENCE =
  'Settings → Providers → Multi-account proxy';

const EARLIER_ACCOUNT_PROXY_SETTINGS_REFERENCE =
  'Settings > Multi-account proxy';

export function isAccountProxySettingsFailure(text: string): boolean {
  return (
    text.includes('account proxy') &&
    (text.includes(ACCOUNT_PROXY_SETTINGS_REFERENCE) ||
      text.includes(EARLIER_ACCOUNT_PROXY_SETTINGS_REFERENCE))
  );
}
