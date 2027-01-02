import {
  canopyCapabilityUnavailableError,
  type CanopyOperationError,
} from '@canopy/core-runtime/runtime/errors';

export const UNRUN_MESSAGE =
  "Couldn't send your message. This chat can't run in the background service yet.";

export const unrunMessageRefusal = (): CanopyOperationError =>
  canopyCapabilityUnavailableError(UNRUN_MESSAGE);
