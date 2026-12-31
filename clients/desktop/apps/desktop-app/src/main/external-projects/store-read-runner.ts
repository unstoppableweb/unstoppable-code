import { join } from 'node:path';
import { StoreReadRunner as SharedStoreReadRunner } from '@canopy/core-runtime/node/external-projects/store-read-runner';

export class StoreReadRunner extends SharedStoreReadRunner {
  constructor() {
    super({
      kind: 'file',
      code: join(__dirname, 'external-projects-store-read-worker.js'),
    });
  }
}
