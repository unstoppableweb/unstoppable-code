import { connectExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import { installDaemonAgentHostCodexTeardown } from './codex-runtime';
import { createDaemonHelperHarness } from './helper-runner';
import { serveDaemonAgentHost } from './server';

const channel = connectExecutionHostChannel();
if (!channel) throw new Error('Launched without an execution host channel.');
installDaemonAgentHostCodexTeardown(channel);
serveDaemonAgentHost(channel, { helpers: createDaemonHelperHarness() });
