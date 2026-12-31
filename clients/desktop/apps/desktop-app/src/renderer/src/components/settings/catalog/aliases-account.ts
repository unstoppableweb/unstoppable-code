import type { SettingsSectionAliases } from './types';

/**
 * Sections whose rows now live on the Account, Public profile and Billing
 * tabs: a request for one opens that tab, scrolled to the row that replaced
 * it.
 *
 * None: these tabs are hosted account pages, and no local section left the
 * rail for them. Security merged into the Account page as a hosted route
 * (`/account/security` still opens it, at its Sign-in section).
 */
export const ACCOUNT_SECTION_ALIASES: SettingsSectionAliases = {};
