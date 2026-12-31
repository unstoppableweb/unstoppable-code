import { isDaemonRoutableCaller } from './daemon-routable-caller';
import type { DesktopDomainAdapter } from './desktop-runtime';

/**
 * `core.catalog.suggestedBots.hide` on the desktop dispatcher (CAN-9818): a
 * member's own Hide of a suggested Bot, which the main window's Bots list
 * sends over the renderer relay. The organization's hosted web core keeps
 * it; this computer writes nothing. The host loads on use, after the
 * organization capabilities it reads. The main window's Hide (its renderer
 * relay surface) fails closed during a daemon outage (CAN-9913); a Remote
 * Control bridge or agent caller keeps today's path.
 */
export function createCoreSuggestedBotsAdapter(): DesktopDomainAdapter {
  return {
    instructions: {
      'core.catalog.suggestedBots.hide': async (params, context) =>
        (
          await import('../organization-capabilities/suggested-bots-host')
        ).hideOrganizationSuggestedBot(params, {
          failClosed: isDaemonRoutableCaller(context.caller),
        }),
    },
  };
}
