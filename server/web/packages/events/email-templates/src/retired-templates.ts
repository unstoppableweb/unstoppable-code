import type { EmailPayload, LaunchEmailTemplate } from '@canopy/email-events';

/**
 * Subscription email templates retired with subscription tiers.
 *
 * The web app no longer publishes them, but an event published by an old web
 * pod during a rollout can still arrive. The worker acknowledges and logs such
 * an event and sends nothing; it never nacks it, so it cannot poison the queue.
 *
 * The launch template names stay in `LAUNCH_EMAIL_TEMPLATES` and the Avro enum
 * (`@canopy/email-events`): removing an enum value is a breaking schema change.
 */
export const RETIRED_LAUNCH_TEMPLATES = [
  'renewal-receipt',
  'payment-failed',
] as const satisfies readonly LaunchEmailTemplate[];

export type RetiredLaunchTemplate = (typeof RETIRED_LAUNCH_TEMPLATES)[number];

/**
 * Generic-template keys retired with subscription tiers, and the
 * whole-workspace share invitation retired with that feature (CAN-10121).
 */
export const RETIRED_GENERIC_TEMPLATE_KEYS: ReadonlySet<string> = new Set([
  'downgrade-scheduled',
  'abandoned',
  'subscription-cancel-requested',
  'subscription-plan-changed',
  'subscription-refund-canceled',
  'seat-refund-released',
  'shared-container-invite',
]);

/** Whether a launch template name is one of the retired subscription templates. */
export function isRetiredLaunchTemplate(
  template: LaunchEmailTemplate,
): template is RetiredLaunchTemplate {
  return RETIRED_LAUNCH_TEMPLATES.some((retired) => retired === template);
}

/**
 * The retired template name an event carries (the launch template, or the
 * generic `templateKey`), or `null` when the event is deliverable.
 */
export function retiredTemplateName(payload: EmailPayload): string | null {
  if (isRetiredLaunchTemplate(payload.template)) {
    return payload.template;
  }
  if (
    payload.template === 'generic-template' &&
    RETIRED_GENERIC_TEMPLATE_KEYS.has(payload.templateKey)
  ) {
    return payload.templateKey;
  }
  return null;
}
