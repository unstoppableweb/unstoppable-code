import { configureCodexAppServerProcessRegistry } from '@canopy/execution-engine/node/agent-host/process/codex-app-server-process-registry';
import { daemonProcessPidStore } from '../agents/claude-process-registry';
import { killChildProcessGroup } from '../lib/process-kill';

configureCodexAppServerProcessRegistry({
  store: daemonProcessPidStore('codex_app_server'),
  killChildProcessGroup,
});

export * from '@canopy/execution-engine/node/agent-host/process/codex-app-server-process-registry';
