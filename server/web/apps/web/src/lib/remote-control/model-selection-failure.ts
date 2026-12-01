import type { ModelSelectionFailure } from '@canopy/ui-shared/components';
import { RemoteControlCommandFailure } from './command-completion';

export function presentModelSelectionFailure(
  cause: unknown,
): ModelSelectionFailure {
  return {
    reported: cause instanceof RemoteControlCommandFailure,
    message:
      cause instanceof Error
        ? cause.message.slice(0, 1000)
        : 'Could not confirm the model change. Try again.',
  };
}
