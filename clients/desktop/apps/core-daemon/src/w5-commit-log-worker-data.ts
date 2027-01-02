import {
  isW5CommitLogWorkerData,
  type W5CommitLogHostWorkerData,
} from '@canopy/core-runtime/node/w5/commit-log/worker-contract';

const ADDON_FIELD =
  'confinementAddon' satisfies keyof W5CommitLogHostWorkerData;

export function isDaemonW5CommitLogWorkerData(
  value: unknown,
): value is W5CommitLogHostWorkerData {
  if (!isW5CommitLogWorkerData(value)) return false;
  const addon: unknown = Reflect.get(value, ADDON_FIELD);
  return addon === undefined || typeof addon === 'string';
}
