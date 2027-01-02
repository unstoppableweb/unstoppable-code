import { connectExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import { serveDictation } from '../dictation-worker';

const channel = connectExecutionHostChannel();
if (!channel) throw new Error('Launched without an execution host channel.');
serveDictation(channel);
