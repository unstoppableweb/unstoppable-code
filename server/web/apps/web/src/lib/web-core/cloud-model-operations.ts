// ---------------------------------------------------------------------------
// Cloud model preflight operations (CAN-6174, plan CP-26), served by the web
// core only, behind the cloud pipelines rollout flag. They list the model
// steps a cloud run can't run as written, with the cloud models the user may
// confirm instead, and save confirmed choices per workflow and schedule
// (`cloud-run-service.ts`). They are not cloud run operations
// (`cloud-pipeline-runs.ts`): serving them never offers "Run on: Cloud".
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_PIPELINE_CLOUD_MODEL_INSTRUCTION_DEFINITIONS,
  CORE_PIPELINE_CLOUD_MODEL_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { cloudPipelineRunsEnabled } from '@/lib/web-core/cloud-pipeline-flag';
import { webCoreCloudRunService } from '@/lib/web-core/cloud-run-service';
import { defineWebCoreOperation } from '@/lib/web-core/operations';

export const WEB_CORE_CLOUD_MODEL_OPERATIONS = {
  'core.pipeline.cloudModels.preflight': defineWebCoreOperation(
    'core.pipeline.cloudModels.preflight',
    CORE_PIPELINE_CLOUD_MODEL_QUERY_DEFINITIONS[
      'core.pipeline.cloudModels.preflight'
    ],
    ({ session, params }) =>
      webCoreCloudRunService.preflightModels(session, params),
    cloudPipelineRunsEnabled,
  ),
  'core.pipeline.cloudModels.save': defineWebCoreOperation(
    'core.pipeline.cloudModels.save',
    CORE_PIPELINE_CLOUD_MODEL_INSTRUCTION_DEFINITIONS[
      'core.pipeline.cloudModels.save'
    ],
    ({ session, params }) =>
      webCoreCloudRunService.saveModelChoices(session, params),
    cloudPipelineRunsEnabled,
  ),
};
