import * as path from 'node:path';
import type { LoginShellProbe } from '@canopy/execution-engine/pipelines/config-paths';
import type { ExecutionHostPort } from './port';

export function createPortLoginShellProbe(
  port: ExecutionHostPort,
): LoginShellProbe {
  return async (request) => {
    if (!path.isAbsolute(request.file)) return undefined;
    const result = await port.probe({
      executable: request.file,
      args: request.args,
      environment: request.env,
      timeoutMs: request.timeoutMs,
      maxOutputBytes: request.maxBuffer,
    });
    return result.ok ? result.stdout : undefined;
  };
}
