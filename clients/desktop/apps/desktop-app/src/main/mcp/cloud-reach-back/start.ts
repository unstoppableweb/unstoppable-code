import { logMainProcessWarn } from '../../lib/main-process-logging';
import type { CloudReachBack } from './runtime';

let running: Promise<
  (CloudReachBack & { stop(): Promise<void> }) | null
> | null = null;

export function startCloudReachBack(): () => void {
  running ??= import('./runtime')
    .then((runtime) => runtime.startCloudReachBackRuntime())
    .catch((error: unknown) => {
      logMainProcessWarn('[cloud-reach-back] Could not start.', error);
      return null;
    });
  return () => {
    const current = running;
    running = null;
    void current?.then((started) => started?.stop());
  };
}

export async function getCloudReachBack(): Promise<CloudReachBack | null> {
  return (await running) ?? null;
}
