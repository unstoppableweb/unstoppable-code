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
