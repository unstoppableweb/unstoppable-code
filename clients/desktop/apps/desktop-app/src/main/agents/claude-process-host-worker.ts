import { connectExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import {
  configureClaudeProcessHostWorker,
  serveClaudeProcessHost,
} from '@canopy/execution-engine/node/agent-host/process/claude-process-host-worker';
import { killChildProcessGroup } from '../lib/process-kill';

configureClaudeProcessHostWorker({ killChildProcessGroup });

export * from '@canopy/execution-engine/node/agent-host/process/claude-process-host-worker';

const channel = connectExecutionHostChannel();
if (channel) serveClaudeProcessHost(channel);
