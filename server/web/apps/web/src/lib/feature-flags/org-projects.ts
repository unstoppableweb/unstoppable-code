import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  buildApiUserFeatureFlagContext,
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { loggerFor } from '../logger';
import { isLaunchDarklyConfigured, variation } from './server';

const CANOPY_ORG_PROJECTS_FLAG = CLIENT_FEATURE_FLAGS.canopyOrgProjectsEnabled;
const ORG_PROJECTS_CAPABILITIES = new Set([
  'org-projects-v1',
  'org-member-code-projects-v1',
  'org-project-reclaim-v1',
  'org-shared-multi-repo-v1',
]);

function warnFeatureFlagOrgProjectsContext(error: unknown): void {
  loggerFor('feature-flags').warn('Organization projects flag failed', {
    error,
  });
}

/**
 * Gate for the organization projects surfaces (CAN-611): the org admin
 * Projects tab, the `/api/account/organizations/[orgId]/projects*` routes, and
 * the portal context switcher. An unconfigured runtime uses the `true`
 * LaunchDarkly-disabled default, but any evaluation failure fails closed with
 * the `false` unavailable value: the surfaces stay hidden and the routes 404.
 */
export async function isCanopyOrgProjectsEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  // Local browser harness only; a configured flag service wins. `1` opts in,
  // and `0` opts out: without LaunchDarkly the flag defaults on, so a spec
  // covering the scoping-off path has to ask for it explicitly.
  if (
    process.env.NODE_ENV === 'development' &&
    process.env.CANOPY_PORTAL_E2E === '1' &&
    !isLaunchDarklyConfigured()
  ) {
    if (process.env.CANOPY_PORTAL_E2E_ORG_PROJECTS === '1') return true;
    if (process.env.CANOPY_PORTAL_E2E_ORG_PROJECTS === '0') return false;
  }
  try {
    return await variation(
      CANOPY_ORG_PROJECTS_FLAG.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    warnFeatureFlagOrgProjectsContext(error);
    return CANOPY_ORG_PROJECTS_FLAG.launchDarklyEnabledUnavailableValue;
  }
}

/**
 * API-user (desktop bearer) counterpart of
 * {@link isCanopyOrgProjectsEnabledForBrowserUser}. Decides whether
 * `org-projects-v1` is minted on `/account` and whether the
 * `/api/v1/projects/*` routes accept the caller. Fails closed
 * on a flag-resolution error instead of escaping as a desktop-facing 500.
 */
export async function isCanopyOrgProjectsEnabledForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  try {
    return await variation(
      CANOPY_ORG_PROJECTS_FLAG.key,
      buildApiUserFeatureFlagContext(user),
    );
  } catch (error) {
    warnFeatureFlagOrgProjectsContext(error);
    return CANOPY_ORG_PROJECTS_FLAG.launchDarklyEnabledUnavailableValue;
  }
}

export function applyCanopyOrgProjectsCapability(
  capabilities: readonly string[],
  enabled: boolean,
): string[] {
  return enabled
    ? [...capabilities]
    : capabilities.filter(
        (capability) => !ORG_PROJECTS_CAPABILITIES.has(capability),
      );
}
