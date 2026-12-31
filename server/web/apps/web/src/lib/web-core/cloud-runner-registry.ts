import 'server-only';
import type { CloudRunnerClient } from './cloud-runner-client';

export type CloudRunRunner = Pick<
  CloudRunnerClient,
  'attached' | 'closed' | 'get' | 'cancel' | 'runControl'
>;

export interface CloudRunRunners {
  runnerOf(operationId: string): CloudRunRunner | null;
}

const runners = new Map<string, CloudRunRunner>();

export function registerCloudRunRunner(
  operationId: string,
  runner: CloudRunRunner,
): () => void {
  const key = operationId.toLowerCase();
  runners.set(key, runner);
  return () => {
    if (runners.get(key) === runner) runners.delete(key);
  };
}

export const WEB_CORE_CLOUD_RUN_RUNNERS: CloudRunRunners = {
  runnerOf(operationId) {
    const runner = runners.get(operationId.toLowerCase());
    return runner === undefined || runner.closed || runner.attached === null
      ? null
      : runner;
  },
};
