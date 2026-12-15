/**
 * Lane 7 slice 1 (CAN-9913): registers the code-graph domain in the Lane 7
 * seam. The gate is DAEMON_CODE_GRAPH_PLATFORMS — the same map the route
 * context used inline before this seam existed. Importing this module
 * activates the registration as a side-effect.
 *
 * Keep this file's scope narrow: selection gate + gateway construction only.
 */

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
