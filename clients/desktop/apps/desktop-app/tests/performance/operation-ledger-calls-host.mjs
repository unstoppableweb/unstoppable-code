import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import { startCanopyDaemon } from '../../../core-daemon/src/daemon';
import { createDaemonW5Host } from '../../../core-daemon/src/w5-host';
import { DAEMON_W5_WORKER_FILE } from '../../../core-daemon/src/w5-worker-file';

const { dataRoot, ownerSecret } = JSON.parse(
  process.env.CANOPY_OPERATION_LEDGER_CALLS_HOST ?? '{}',
);
if (!dataRoot || !ownerSecret)
  throw new Error(
    'CANOPY_OPERATION_LEDGER_CALLS_HOST needs dataRoot and ownerSecret.',
  );

const workerEntry = join(dirname(dataRoot), 'w5', DAEMON_W5_WORKER_FILE);
await build({
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  external: ['node:*'],
  logLevel: 'silent',
  entryPoints: [
    join(
      dirname(fileURLToPath(import.meta.url)),
      '../../../core-daemon/src/w5-commit-log-worker.ts',
    ),
  ],
  outfile: workerEntry,
});

const ownership = STORAGE_OWNERSHIP.map((row) =>
  row.id === 'operation_ledger'
    ? { ...row, transitionOwner: 'daemon', currentWriters: [] }
    : row,
);

const daemon = await startCanopyDaemon({
  dataRoot,
  runtimeMode: 'dev',
  buildVersion: 'operation-ledger-calls',
  brandId: 'canopy',
  secureDataRoot: join(dataRoot, 'secure'),
  coworkManagedDirName: '.canopy',
  environment: process.env,
  idleGraceMs: 600_000,
  ownerSecret: Buffer.from(ownerSecret, 'hex'),
  operationLedger: { ownership },
  createW5Host: (options) =>
    createDaemonW5Host({
      ...options,
      workerEntry: options.workerEntry ?? workerEntry,
    }),
  pipelines: {},
});

let stopping = false;
async function stop(reason) {
  if (stopping) return;
  stopping = true;
  await daemon.stop(reason);
  process.exit(0);
}

process.on('message', (message) => {
  if (message?.command === 'stop') void stop('benchmark');
});
process.on('disconnect', () => void stop('parent-gone'));

process.send({
  ready: true,
  pid: process.pid,
  endpointPath: daemon.descriptor.endpoint.path,
  tokenRef: daemon.descriptor.tokenRef,
});
