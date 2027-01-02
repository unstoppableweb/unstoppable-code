import * as path from 'node:path';
import type { PlatformExecutionProcessServices } from '@canopy/core-runtime';
import { runExecutionProbe } from '@canopy/desktop-shared/node/execution-host/owned-process-host';
import {
  type ExecutionHostLaunchRequest,
  type ExecutionHostPort,
  type ExecutionHostProcess,
  ReportedExecutionHost,
} from '@canopy/desktop-shared/node/execution-host/port';
import { forkHelperProcess, type HelperProcess } from '../lib/helper-process';

class UtilityExecutionHost extends ReportedExecutionHost {
  constructor(private readonly child: HelperProcess) {
    super();
    child.on('spawn', () => this.reportSpawn());
    child.on('message', (message: unknown) => this.reportMessage(message));
    child.on('exit', (code: number) => this.reportExit(code));
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  postMessage(message: unknown): void {
    this.child.postMessage(message);
  }

  kill(): boolean {
    return this.child.kill();
  }
}

export function createUtilityProcessHostPort(
  options: {
    readonly entryDirectory?: string;
    readonly services?: () => PlatformExecutionProcessServices;
  } = {},
): ExecutionHostPort {
  const entryDirectory = options.entryDirectory ?? __dirname;
  let services: Promise<PlatformExecutionProcessServices> | undefined;
  const probeServices = (): Promise<PlatformExecutionProcessServices> => {
    services ??= options.services
      ? Promise.resolve(options.services())
      : Promise.all([
          import('@canopy/core-platform/supervision/execution-process'),
          import('@canopy/core-platform/platform-services'),
        ]).then(
          ([
            { createExecutionProcessServices },
            { hostPlatformOperatingSystem },
          ]) =>
            createExecutionProcessServices({
              os: hostPlatformOperatingSystem(),
            }),
        );
    return services;
  };
  return {
    launch(request: ExecutionHostLaunchRequest): ExecutionHostProcess {
      return new UtilityExecutionHost(
        forkHelperProcess(path.join(entryDirectory, request.entry), [], {
          serviceName: request.serviceName,
          ...(request.env ? { env: { ...process.env, ...request.env } } : {}),
        }),
      );
    },
    probe: async (request) =>
      runExecutionProbe(await probeServices(), process.cwd(), request),
  };
}

let port: ExecutionHostPort | undefined;

export function getExecutionHostPort(): ExecutionHostPort {
  port ??= createUtilityProcessHostPort();
  return port;
}

export function setExecutionHostPort(
  next: ExecutionHostPort | undefined,
): void {
  port = next;
}
