import { isHostAbsolutePath } from '@canopy/protocol/canopy-core';

const GENERIC_MESSAGE = 'This change was refused.';

const PATH_START = /(?:^|[^\w.~-])(?:\/|~\/|[A-Za-z]:[\\/]|\\|file:)/i;

export function w5PathFreeMessage(message: string): string {
  return PATH_START.test(message) || isHostAbsolutePath(message)
    ? GENERIC_MESSAGE
    : message;
}
