import type {
  ChatSendAuthRefusal,
  ChatSendRefusal,
} from '@canopy/desktop-shared/types';

export const wasSavedThenRefused = (
  refusal: ChatSendAuthRefusal | ChatSendRefusal | undefined,
): boolean =>
  refusal !== undefined && 'saved' in refusal && refusal.saved === true;
