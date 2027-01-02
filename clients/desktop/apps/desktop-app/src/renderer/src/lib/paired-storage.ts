import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';

export function namesPairedComputer(key: string): boolean {
  const slash = key.indexOf('/');
  return isPairedComputerId(slash < 0 ? key : key.slice(0, slash));
}
