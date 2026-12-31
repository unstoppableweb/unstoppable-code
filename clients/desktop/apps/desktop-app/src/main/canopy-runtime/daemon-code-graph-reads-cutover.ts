import {
  createCodeGraphDaemonRoute,
  type CodeGraphDaemonRoute,
} from '../code-graph/daemon-code-graph-route';
import {
  registerDaemonDomainCutover,
  DAEMON_DOMAIN_IDS,
} from './electron-daemon-runtime-client';

registerDaemonDomainCutover<CodeGraphDaemonRoute>(
  DAEMON_DOMAIN_IDS.codeGraph,
  createCodeGraphDaemonRoute,
);

export type { CodeGraphDaemonRoute };
