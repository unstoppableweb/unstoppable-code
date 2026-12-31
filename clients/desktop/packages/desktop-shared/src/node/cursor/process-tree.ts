import { killProcessGroupByPid } from '@canopy/execution-engine/node/lib/process-kill';

export function terminateProcessTree(
  pid: number | undefined,
  signal: NodeJS.Signals,
): void {
  if (!pid || pid <= 0) return;
  const effective: NodeJS.Signals =
    process.platform === 'win32' ? 'SIGKILL' : signal;
  void killProcessGroupByPid(pid, effective).catch(() => undefined);
}
