/**
 * Lane 7 PR 7.6 (CAN-9913, CAN-9910): registers the pipeline execution reads
 * domain in the Lane 7 seam. The gate is DAEMON_PIPELINE_READ_PLATFORMS — the
 * same map `daemon-pipeline-read-route.ts` uses inline. Importing this module
 * activates the registration as a side-effect.
 *
 * Keep this file's scope narrow: selection gate + gateway construction only.
 */

import {
  createPipelineReadDaemonRoute,
  type PipelineReadDaemonRoute,
} from '../lib/daemon-pipeline-read-route';
import {
  DAEMON_DOMAIN_IDS,
  registerDaemonDomainCutover,
} from './electron-daemon-runtime-client';

registerDaemonDomainCutover<PipelineReadDaemonRoute>(
  DAEMON_DOMAIN_IDS.pipelineReads,
  createPipelineReadDaemonRoute,
);
