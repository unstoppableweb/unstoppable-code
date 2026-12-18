import { join } from 'node:path';

export function startupRepairCheckpointPath(dataRoot: string): string {
  return join(dataRoot, 'delegation-startup-stream-repair.json');
}
