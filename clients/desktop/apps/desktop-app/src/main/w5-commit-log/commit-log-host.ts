export { W5CommitLogHost } from '@canopy/core-runtime/node/w5/commit-log-host';
let shutDown = false;
export function shutdownW5CommitLogHost(): Promise<void> {
  shutDown = true;
  return Promise.resolve();
}
export function isW5CommitLogHostShutDown(): boolean {
  return shutDown;
}
export function runningW5CommitLogWorkers(): number {
  return 0;
}
