// Bundled thread-worker entry (CAN-9055 B3): the packaged daemon's sealed
// read, off main's thread because the strict check hashes the whole app.
// Registered in scripts/lib/utility-worker-entries.mjs and built by
// electron.vite.config.ts; migration-channel.ts posts the request.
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
