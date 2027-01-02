import {
  installBinaryPreviewWorker,
  type BinaryPreviewWorkerScope,
} from '@canopy/ui-rich/binary/worker';

declare const self: BinaryPreviewWorkerScope;

installBinaryPreviewWorker(self);
