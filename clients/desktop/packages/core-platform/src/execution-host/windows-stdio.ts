import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  createJobLauncher,
  type LaunchRequest,
  type LaunchedTree,
} from '../supervision/owned-child';

export interface WindowsStdioPort {
  launch(
    request: LaunchRequest,
  ): Pick<LaunchedTree, 'pid' | 'pipes' | 'resume' | 'stop' | 'exited'>;
  connect(path: string, input: boolean): Duplex;
}

export function createWindowsStdioPort(nativePath: string): WindowsStdioPort {
  const jobs = createJobLauncher({ os: 'win32', nativePath });
  return {
    launch: (request) => jobs.launch(request),
    connect: (path, input) => connect({ path, allowHalfOpen: input }),
  };
}
