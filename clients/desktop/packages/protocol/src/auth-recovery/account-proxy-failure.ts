/**
 * Where the desktop's account proxy accounts are fixed, as chat errors name
 * it: the proxy's row on the Providers page.
 */
export const ACCOUNT_PROXY_SETTINGS_REFERENCE =
  'Settings → Providers → Multi-account proxy';

/**
 * The reference a desktop from before the proxy moved to Providers writes,
 * and the one in chat errors saved back then.
 */
const EARLIER_ACCOUNT_PROXY_SETTINGS_REFERENCE =
  'Settings > Multi-account proxy';

/**
 * Whether a chat error row is the desktop's own "the account proxy has no
 * account that can run this" failure, which only proxy settings can fix.
 * The desktop writes that message with a reference above, so the match is
 * on Canopy's copy, never on provider text.
 */
export function isAccountProxySettingsFailure(text: string): boolean {
  return (
    text.includes('account proxy') &&
    (text.includes(ACCOUNT_PROXY_SETTINGS_REFERENCE) ||
      text.includes(EARLIER_ACCOUNT_PROXY_SETTINGS_REFERENCE))
  );
}
