import { HAIRLINE_INSET_RING_CLASS } from '../../lib/row-chips';

export const TRANSCRIPT_CARD_CLASS = `overflow-hidden rounded-xl bg-base ${HAIRLINE_INSET_RING_CLASS} ring-line-base`;

export const TRANSCRIPT_CARD_TILE_CLASS =
  'flex size-9 shrink-0 items-center justify-center rounded-sm bg-subtle fg-secondary [&_svg]:size-4';

export const TRANSCRIPT_ROW_CARD_BLEED_CLASS = [
  '[&[data-role=assistant]>:has(.markdown-code-copy-host,.canopy-markdown-table)]:w-full',
  '[&[data-role=assistant]_.canopy-transcript-prose>.markdown-code-copy-host]:-mx-3',
  '[&_[data-transcript-card]]:-mx-3',
  '[&_[data-chat-reveal-body]_[data-transcript-card]]:ml-0',
  '[&_[data-testid=chat-tool-step-live]_[data-transcript-card]]:ml-0',
  '[[data-chat-reveal-body]_&_[data-transcript-card]]:ml-0',
  '[[data-testid=chat-tool-step-live]_&_[data-transcript-card]]:ml-0',
].join(' ');
