import { connectExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import { serveDaemonAgentHost } from './server';

const channel = connectExecutionHostChannel();
if (!channel) throw new Error('Launched without an execution host channel.');
serveDaemonAgentHost(channel);
