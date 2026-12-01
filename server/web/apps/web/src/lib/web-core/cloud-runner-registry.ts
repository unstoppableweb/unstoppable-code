// ---------------------------------------------------------------------------
// The cloud runners this web core pod holds, by run (CAN-6214, plan CP-21).
//
// The run supervisor (CP-19) opens one runner client per delegation it owns
// (`openCloudRunnerClient`) and registers it here under the run's operation
// id, so the run's reads and controls reach its runner while this pod holds
// it. A run whose runner another pod holds, or none, is served from its
// records; a control that needs the runner is refused until it is back.
//
// A cloud run's execution id on its runner is its operation id: the
// supervisor starts it with that id, so nothing maps one to the other.
// ---------------------------------------------------------------------------

import 'server-only';
import type { CloudRunnerClient } from './cloud-runner-client';

/** What the run reads and controls call on a run's runner. */
export type CloudRunRunner = Pick<
  CloudRunnerClient,
  'attached' | 'closed' | 'get' | 'cancel' | 'runControl'
>;

export interface CloudRunRunners {
  /** The run's runner, while one is attached here; null otherwise. */
  runnerOf(operationId: string): CloudRunRunner | null;
}

const runners = new Map<string, CloudRunRunner>();

/**
 * Registers the runner of a run; returns its unregistration. A newer
 * runner of the same run (a new lease epoch) replaces it.
 */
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
    // A detached runner's calls wait for it to attach again: never wait here.
    return runner === undefined || runner.closed || runner.attached === null
      ? null
      : runner;
  },
};
