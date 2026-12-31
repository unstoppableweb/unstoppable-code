import { openAccountScreen } from '@/lib/account-screen';

/**
 * Sign in from a hosted settings recovery state through the shared account
 * screen (CAN-10018), the same one the account menu and every contextual
 * prompt open. The account change it announces reloads hosted settings for
 * the signed-in account; closing the screen changes nothing. The screen shows
 * any failure next to the method that failed, so this page raises none.
 */
export function startHostedSettingsSignIn(): void {
  openAccountScreen();
}
