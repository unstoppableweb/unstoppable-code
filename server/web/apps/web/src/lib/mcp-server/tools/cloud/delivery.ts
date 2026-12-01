import { CHAT_INPUT_REFUSALS } from '@canopy/protocol/remote-control/shell/input-delivery';

export const managedSteeringUnavailable: {
  readonly code: 'steering-unavailable';
  readonly summary: string;
} = {
  code: 'steering-unavailable',
  summary: CHAT_INPUT_REFUSALS['steering-unavailable'],
};
