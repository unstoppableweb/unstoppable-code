import { dirname, join, win32 } from 'node:path';
import {
  createPlatformEndpointServices,
  hostPlatformServices,
  OWNED_CHILD_FILE,
  WINDOWS_PROCESS_FILE,
} from '@canopy/core-platform';
import { connectExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { configureW5RootPresenceWindowsHost } from '../../w5-root-presence';
import { servePipelineHost } from './server';

const channel = connectExecutionHostChannel();
if (!channel) throw new Error('Launched without an execution host channel.');
const os = hostOperatingSystem();
if (os !== 'darwin' && os !== 'linux' && os !== 'win32')
  throw new Error('Daemon pipelines run on macOS, Linux and Windows only.');
const windowsHost =
  os === 'win32'
    ? {
        windowsProcessPath: win32.normalize(
          join(dirname(process.execPath), WINDOWS_PROCESS_FILE),
        ),
        ownedChildPath: win32.normalize(
          join(dirname(process.execPath), OWNED_CHILD_FILE),
        ),
      }
    : undefined;
if (windowsHost) configureW5RootPresenceWindowsHost(windowsHost);
const { supervision } = hostPlatformServices(
  createPlatformEndpointServices(os),
  windowsHost ?? {},
);
servePipelineHost({
  channel,
  inspectProcess: async (pid) => {
    const found = await supervision.inspectProcess({ pid });
    return found.state === 'running'
      ? { state: 'running', startIdentity: found.startIdentity }
      : { state: found.state };
  },
});
