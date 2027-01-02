import { isDaemonRoutableCaller } from './daemon-routable-caller';
import type { DesktopDomainAdapter } from './desktop-runtime';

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
