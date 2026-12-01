import {
  installOfficeParseWorker,
  type OfficeWorkerScope,
} from '@canopy/ui-rich/office/worker';

declare const self: OfficeWorkerScope;

installOfficeParseWorker(self);
