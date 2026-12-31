import { agentRunLaunchUnavailableError } from '@canopy/core-runtime/node/agent/turns/worker-agent-runs';
import type { SubagentExecutionWorker } from '@canopy/core-runtime/node/agent/turns';
import { createDaemonSubagentRunRoute } from '../canopy-runtime/daemon-subagent-run-route';

const daemonSubagentWorker = createDaemonSubagentRunRoute();

export const desktopSubagentWorker: SubagentExecutionWorker = {
  run: (params, signal) =>
    params.delegationRef
      ? daemonSubagentWorker.run(params, signal)
      : Promise.reject(agentRunLaunchUnavailableError()),
};
