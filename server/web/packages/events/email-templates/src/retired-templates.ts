import type { EmailPayload, LaunchEmailTemplate } from '@canopy/email-events';

export const RETIRED_LAUNCH_TEMPLATES = [
  'renewal-receipt',
  'payment-failed',
] as const satisfies readonly LaunchEmailTemplate[];

export type RetiredLaunchTemplate = (typeof RETIRED_LAUNCH_TEMPLATES)[number];

export const RETIRED_GENERIC_TEMPLATE_KEYS: ReadonlySet<string> = new Set([
  'downgrade-scheduled',
  'abandoned',
  'subscription-cancel-requested',
  'subscription-plan-changed',
  'subscription-refund-canceled',
  'seat-refund-released',
  'shared-container-invite',
]);

export function isRetiredLaunchTemplate(
  template: LaunchEmailTemplate,
): template is RetiredLaunchTemplate {
  return RETIRED_LAUNCH_TEMPLATES.some((retired) => retired === template);
}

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
