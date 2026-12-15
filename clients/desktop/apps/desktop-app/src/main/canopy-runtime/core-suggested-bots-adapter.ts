import type { DesktopDomainAdapter } from './desktop-runtime';

/**
 * `core.catalog.suggestedBots.hide` on the desktop dispatcher (CAN-9818): a
 * member's own Hide of a suggested Bot, which the main window's Bots list
 * sends over the renderer relay. The organization's hosted web core keeps
 * it; this computer writes nothing. The host loads on use, after the
 * organization capabilities it reads.
 */
export function createCoreSuggestedBotsAdapter(): DesktopDomainAdapter {
  return {
    instructions: {
      'core.catalog.suggestedBots.hide': async (params) =>
        (
          await import('../organization-capabilities/suggested-bots-host')
        ).hideOrganizationSuggestedBot(params),
    },
  };
}
