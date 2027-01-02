import type { W5CommitLogHost } from '../../../w5-commit-log/commit-log-host';

export async function shutdownW5BoundaryHost(
  host: W5CommitLogHost,
): Promise<void> {
  await host.shutdown();
  while (host.runningWorkerCount > 0)
    await new Promise<void>((resolve) => {
      const unsubscribe = host.onWorkerExit(() => {
        unsubscribe();
        resolve();
      });
    });
  expect(host.runningWorkerCount).toBe(0);
}
