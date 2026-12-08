import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { variation, variationWithSource } from './server';
import { isWebhookOrchestratorRequestsEnabledFor } from './webhook-orchestrator-requests';

const FLAG = CLIENT_FEATURE_FLAGS.canopyDesktopWebhookWorkflows;

/**
 * Workflow webhooks for one account (`canopy-desktop-webhook-workflows`, on
 * top of the personal webhook flag): whether Settings → Connections →
 * Webhooks and a workflow's Trigger tab offer Workflow webhooks, whether the
 * binding settings operations answer, and whether the public workflow run
 * endpoints accept a workflow token's requests. Both flags must be on.
 * Anonymous users never get it; a context that cannot be built falls back to
 * the flag's unavailable value (`false`).
 */
export async function isWebhookWorkflowsEnabledFor(
  user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
): Promise<boolean> {
  if (user.isAnonymous) return false;
  if (!(await isWebhookOrchestratorRequestsEnabledFor(user))) return false;
  try {
    return await variation(
      FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Webhook workflows flag context failed', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return FLAG.launchDarklyEnabledUnavailableValue;
  }
}

/** Whether workflow webhooks are on, off, or couldn't be told just now. */
export type WebhookWorkflowsFlagState = 'on' | 'off' | 'unknown';

/**
 * Both workflow webhook flags for one account, telling a definite "off"
 * apart from a lookup that failed. Work already accepted acts only on a
 * definite answer: a brief flag outage defers it instead of failing it.
 */
export async function webhookWorkflowsFlagState(
  user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
): Promise<WebhookWorkflowsFlagState> {
  if (user.isAnonymous) return 'off';
  let context: Awaited<ReturnType<typeof buildBrowserUserFeatureFlagContext>>;
  try {
    context = await buildBrowserUserFeatureFlagContext(user);
  } catch (error) {
    loggerFor('feature-flags').warn('Webhook workflows flag context failed', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return 'unknown';
  }
  const [personal, workflows] = await Promise.all([
    variationWithSource(
      CLIENT_FEATURE_FLAGS.canopyDesktopWebhookOrchestratorRequests.key,
      context,
      { allowCachedPresentation: true },
    ),
    variationWithSource(FLAG.key, context, { allowCachedPresentation: true }),
  ]);
  const known = [personal, workflows].filter(
    (flag) => flag.source !== 'unavailable',
  );
  if (known.some((flag) => !flag.value)) return 'off';
  return known.length === 2 ? 'on' : 'unknown';
}
