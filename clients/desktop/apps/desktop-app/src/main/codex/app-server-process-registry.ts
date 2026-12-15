import { configureCodexAppServerProcessRegistry } from '@canopy/execution-engine/node/agent-host/process/codex-app-server-process-registry';
import { daemonProcessPidStore } from '../agents/claude-process-registry';
import { killChildProcessGroup } from '../lib/process-kill';

// The registry moved to the execution engine (CAN-6995). Its PID records live
// on core-daemon, their single writer (CAN-9909); main keeps its process-group kill.
configureCodexAppServerProcessRegistry({
  store: daemonProcessPidStore('codex_app_server'),
  killChildProcessGroup,
});

export * from '@canopy/execution-engine/node/agent-host/process/codex-app-server-process-registry';
