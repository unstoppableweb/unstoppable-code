import { join } from 'node:path';

export function daemonCopilotRuntimeReceiptsDir(dataRoot: string): string {
  return join(dataRoot, 'daemon-copilot-runtime-receipts');
}

export function daemonCopilotRuntimeStateDir(dataRoot: string): string {
  return join(dataRoot, 'daemon-copilot-runtime-state');
}
