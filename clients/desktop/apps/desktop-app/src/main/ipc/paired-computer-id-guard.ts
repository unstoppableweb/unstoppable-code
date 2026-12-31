import { refusesPairedComputerIds } from '../../shared/paired-computer-target';
import { IdentifierValidationError } from '../lib/validation';

export function refusePairedComputerIds(
  channel: string,
  args: readonly unknown[],
): void {
  if (refusesPairedComputerIds(channel, args))
    throw new IdentifierValidationError(
      'Invalid id: it belongs to another computer',
    );
}
