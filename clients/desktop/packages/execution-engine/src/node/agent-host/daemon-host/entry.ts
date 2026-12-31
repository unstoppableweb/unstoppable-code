import { connectExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import { installDaemonAgentHostCodexTeardown } from './codex-runtime';
import { createDaemonHelperHarness } from './helper-runner';
import { serveDaemonAgentHost } from './server';

const channel = connectExecutionHostChannel();
if (!channel) throw new Error('Launched without an execution host channel.');
// The host's detached Codex app-servers stop with it, never orphaned.
installDaemonAgentHostCodexTeardown(channel);
// CAN-9909 B2/B2c: the daemon's Claude and Codex structured helpers run here.
serveDaemonAgentHost(channel, { helpers: createDaemonHelperHarness() });
