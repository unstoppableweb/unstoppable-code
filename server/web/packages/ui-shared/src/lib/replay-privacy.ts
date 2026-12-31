export const REPLAY_BLOCK_CLASS = 'ph-no-capture';

export const replayBlockOf = (trigger: Element | null): string =>
  trigger?.closest(`.${REPLAY_BLOCK_CLASS}`) === null
    ? ''
    : ` ${REPLAY_BLOCK_CLASS}`;

export const REPLAY_MASK_CLASS = 'ph-mask';

export const AUTOCAPTURE_IGNORE_CLASS = 'ph-sensitive';

export const AUTOCAPTURE_EXCLUDE_CLASSES =
  'ph-no-autocapture ph-no-deadclick ph-no-rageclick';
