// ---------------------------------------------------------------------------
// Cloud Environment operations (CAN-6215, plan CP-27), served by the web core
// only, behind the cloud pipelines rollout flag. Browsers and desktops reach
// them over their web core connections; neither desktop nor the daemon
// serves them (`capability_unavailable`).
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_CLOUD_ENVIRONMENT_INSTRUCTION_DEFINITIONS,
  CORE_CLOUD_ENVIRONMENT_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { cloudPipelineRunsEnabled } from '@/lib/web-core/cloud-pipeline-flag';
import {
  WEB_CORE_CLOUD_ENVIRONMENT_DEPS,
  getCloudEnvironment,
  saveCloudEnvironment,
  type CloudEnvironmentCaller,
} from '@/lib/web-core/cloud-environments';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { defineWebCoreOperation } from '@/lib/web-core/operations';

function callerOf(session: WebCoreSession): CloudEnvironmentCaller {
  return {
    userId: session.user.id,
    userExternalId: session.user.externalId,
  };
}

export const WEB_CORE_CLOUD_ENVIRONMENT_OPERATIONS = {
  'core.cloudEnvironment.get': defineWebCoreOperation(
    'core.cloudEnvironment.get',
    CORE_CLOUD_ENVIRONMENT_QUERY_DEFINITIONS['core.cloudEnvironment.get'],
    ({ session, params }) =>
      getCloudEnvironment(
        callerOf(session),
        params.scope,
        WEB_CORE_CLOUD_ENVIRONMENT_DEPS,
      ),
    cloudPipelineRunsEnabled,
  ),
  'core.cloudEnvironment.save': defineWebCoreOperation(
    'core.cloudEnvironment.save',
    CORE_CLOUD_ENVIRONMENT_INSTRUCTION_DEFINITIONS[
      'core.cloudEnvironment.save'
    ],
    ({ session, params }) =>
      saveCloudEnvironment(
        callerOf(session),
        params,
        WEB_CORE_CLOUD_ENVIRONMENT_DEPS,
      ),
    cloudPipelineRunsEnabled,
  ),
};
