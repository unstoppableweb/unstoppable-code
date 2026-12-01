/**
 * Button and notice styling shared by every public `/share/*` lander.
 *
 * These pages are anonymous marketing-adjacent surfaces rather than app
 * chrome, so they use a squared control (`rounded-md`) rather than the pill
 * `@canopy/ui-shared` `Button`. Keeping the class strings here means the
 * pipeline, skill, plugin, agent, and workspace landers cannot drift from each
 * other the way they would with the styling inlined per component.
 */

import {
  SHARE_LANDER_BUTTON_CLASS_NAME,
  SHARE_LANDER_SECONDARY_BUTTON_CLASS_NAME,
} from '@canopy/ui-shared/lib';

/**
 * The primary recipe is the shared one a busy `ControlButton` renders with
 * `presentation="share-lander-primary"` and `loading`, so the install button cannot drift from the
 * plain buttons and links beside it.
 */
export const SHARE_CTA_PRIMARY_CLASS = SHARE_LANDER_BUTTON_CLASS_NAME;

export const SHARE_CTA_SECONDARY_CLASS =
  SHARE_LANDER_SECONDARY_BUTTON_CLASS_NAME;

export const SHARE_CTA_LINK_CLASS =
  'text-s fg-secondary hover:fg-primary hover:underline';

/**
 * The lander notice card — the treatment the pipeline lander uses for its
 * definition-only warning. Consequential facts that change what pressing the
 * install button does live here, next to the button, and are never deferred
 * into a disclosure.
 */
export const SHARE_NOTICE_CLASS =
  'rounded-xl border bg-card p-4 text-s fg-secondary sm:p-5';
