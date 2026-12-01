import type { EmailPayload, LaunchEmailTemplate } from '@canopy/email-events';

import type { RetiredLaunchTemplate } from './retired-templates';
import type { RenderableTemplate } from './template-model';
import { autoTopUpReceiptTemplate } from './templates/auto-top-up-receipt';
import { genericTemplate } from './templates/generic-template';
import { inviteTemplate } from './templates/invite';
import { topUpFailedTemplate } from './templates/top-up-failed';
import { topUpReceiptTemplate } from './templates/top-up-receipt';
import { workDigestTemplate } from './templates/work-digest';

/**
 * Maps the `payload.template` discriminant to the template that renders it.
 * Each entry is typed to its own payload variant, so a template can only be
 * registered against the payload it actually renders. The retired subscription
 * templates (`retired-templates.ts`) have no entry: they are acknowledged and
 * dropped, never rendered.
 */
export const TEMPLATE_REGISTRY: {
  [K in Exclude<
    LaunchEmailTemplate,
    RetiredLaunchTemplate
  >]: RenderableTemplate<Extract<EmailPayload, { template: K }>>;
} = {
  'top-up-receipt': topUpReceiptTemplate,
  'auto-top-up-receipt': autoTopUpReceiptTemplate,
  'top-up-failed': topUpFailedTemplate,
  'work-digest': workDigestTemplate,
  invite: inviteTemplate,
  'generic-template': genericTemplate,
};
