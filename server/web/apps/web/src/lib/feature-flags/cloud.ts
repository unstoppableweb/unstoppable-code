import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import {
  isAgenticCoreConfigured,
  isAgenticCoreEnabledByDeployment,
} from '../agentic-core/config';
import { loggerFor } from '../logger';
import { variation } from './server';

const CANOPY_CLOUD_AGENTS_FLAG = CLIENT_FEATURE_FLAGS.canopyCloudAgents;

/** {@link resolveCloudSurface}'s answer for one user. */
export type CloudSurfaceState = 'available' | 'unconfigured' | 'disabled';

/**
 * Whether the cloud (Agentic Core) surface is open to `user` (CAN-7958):
 *
 * 1. Under the portal E2E harness, outside a production build, its opt-in is
 *    the only input. A production build compiles this step out (CAN-8179);
 *    the harness's production mode drives the flag through its LaunchDarkly
 *    stub instead.
 * 2. `AGENTIC_CORE_ENABLED=false` (Helm's kill switch) → `disabled`.
 * 3. Any of the three `AGENTIC_CORE_*` connection settings missing →
 *    `unconfigured`. The API answers 501 `capability_unavailable` and pages
 *    hide the cloud UI, instead of rendering it and failing every call.
 * 4. The `canopy-cloud-agents` flag → `available` or `disabled`.
 */
export async function resolveCloudSurface(
  user: BrowserFeatureFlagUser & { isAnonymous?: boolean },
): Promise<CloudSurfaceState> {
  // The Portal browser harness is hermetic and deliberately runs without a
  // LaunchDarkly SDK key. Under the harness marker this opt-in is the ONLY
  // input: a spec that sets it exercises the cloud surface, and every other
  // spec sees it off regardless of the LaunchDarkly-disabled default. That
  // default is `true` so ordinary local development reaches cloud without an
  // SDK key, which would otherwise leak the surface into every hermetic spec.
  // The harness owns both variables; ordinary local development never sets the
  // marker. The `NODE_ENV` test sits in the same expression as the marker read
  // so a production build strips the seam (CAN-8179). It stays ahead of the
  // configuration check, so development harness specs need no
  // `AGENTIC_CORE_*` values.
  if (
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1'
  ) {
    return process.env.CANOPY_PORTAL_E2E_CLOUD_AGENTS === '1'
      ? 'available'
      : 'disabled';
  }
  if (!isAgenticCoreEnabledByDeployment()) return 'disabled';
  if (!isAgenticCoreConfigured()) return 'unconfigured';
  return (await evaluateCloudAgentsFlag(user)) ? 'available' : 'disabled';
}

/**
 * Whether the cloud surface is `available` to a browser (Chat tab) user. Mirrors
 * the `portal.ts` browser helpers: the `/chat` page resolves this server-side
 * and threads the boolean down so the Cloud sidebar section and the cloud
 * bootstrap hook stay inert when it is off, and `cloudRoute` re-checks it so
 * every `/api/cloud/*` endpoint 404s while the surface is dark.
 *
 * The LaunchDarkly-disabled default is `true` so a local runtime without an
 * SDK key can exercise the surface against staging Core (`prepare:dev` seeds
 * the credentials). Every deployed environment sets `LAUNCHDARKLY_SDK_KEY`, so
 * there the flag's live value governs and any failure — context load or
 * evaluation — falls back to `launchDarklyEnabledUnavailableValue` (`false`)
 * and the cloud surface stays hidden.
 */
export async function isCloudAgentsEnabledForBrowserUser(
  user: BrowserFeatureFlagUser & { isAnonymous?: boolean },
): Promise<boolean> {
  return (await resolveCloudSurface(user)) === 'available';
}

async function evaluateCloudAgentsFlag(
  user: BrowserFeatureFlagUser & { isAnonymous?: boolean },
): Promise<boolean> {
  try {
    return await variation(
      CANOPY_CLOUD_AGENTS_FLAG.key,
      // Anonymous sessions have no memberships. Supply that context directly
      // so flag evaluation never loads account/organization data for a guest.
      await buildBrowserUserFeatureFlagContext(
        user.isAnonymous
          ? {
              ...user,
              organizationExternalIds: [],
              organizationTeamExternalIds: [],
            }
          : user,
      ),
    );
  } catch (error) {
    loggerFor('feature-flags').warn('Browser cloud-agents context failed', {
      error,
    });
    // Deliberately the enabled-but-unavailable fallback rather than the
    // disabled default used elsewhere: the disabled default is ON purely so an
    // unconfigured local runtime can reach the surface, and a thrown context
    // load or evaluation must never be the reason a deployed environment
    // exposes a dark-launched feature.
    return CANOPY_CLOUD_AGENTS_FLAG.launchDarklyEnabledUnavailableValue;
  }
}
