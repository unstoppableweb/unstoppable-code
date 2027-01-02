import * as path from 'node:path';
import { createArchiveIoRunner } from '@canopy/core-runtime/node/archive/io/archive-io-runner';
import { killProcessGroupByPid } from '@canopy/execution-engine/node/lib/process-kill';
import { forkHelperProcess } from '../lib/helper-process';
import { getObservabilityService } from '../observability';

const runner = createArchiveIoRunner({
  start: () =>
    forkHelperProcess(path.join(__dirname, 'archive-io-worker.js'), [], {
      serviceName: 'archive-io',
    }),
  killProcessGroup: killProcessGroupByPid,
  recordDiagnostic: (diagnostic) =>
    getObservabilityService().recordSessionDiagnostic(diagnostic),
});

export const runArchiveIoRequest = runner.run;
export const shutdownArchiveIoRunner = runner.shutdown;
