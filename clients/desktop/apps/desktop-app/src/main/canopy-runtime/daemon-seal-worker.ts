import { parentPort, workerData } from 'node:worker_threads';
import { createPeerIdentityServices } from '@canopy/core-platform';

function field(name: string): string {
  const value: unknown =
    typeof workerData === 'object' && workerData !== null
      ? Reflect.get(workerData, name)
      : undefined;
  if (typeof value !== 'string') throw new Error('Invalid sealed read.');
  return value;
}

parentPort?.postMessage(
  createPeerIdentityServices({
    os: 'darwin',
    nativePath: field('nativePath'),
  }).readSealedDaemonCdhash(field('bundle'), {
    team: field('team'),
    identifier: field('identifier'),
  }),
);
