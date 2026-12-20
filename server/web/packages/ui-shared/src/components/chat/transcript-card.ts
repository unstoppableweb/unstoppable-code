import { HAIRLINE_INSET_RING_CLASS } from '../../lib/row-chips';

/**
 * The one look for a settled card in the chat transcript (changed files,
 * answered questions): the page fill inside the house hairline, on the user
 * bubble's 16px corner, so cards and bubbles read as one family. Consumers
 * add layout and padding only. A card drawn through `Surface` takes the
 * `outline` level at corner `16`, the same hairline on the transcript's own
 * page fill (the work, proposal and workflow run cards).
 */
export const TRANSCRIPT_CARD_CLASS = `overflow-hidden rounded-xl bg-base ${HAIRLINE_INSET_RING_CLASS} ring-line-base`;

/** A transcript card's 36px leading glyph tile, on the one subtle fill. */
export const TRANSCRIPT_CARD_TILE_CLASS =
  'flex size-9 shrink-0 items-center justify-center rounded-sm bg-subtle fg-secondary [&_svg]:size-4';

/**
 * For a transcript message row that insets its text with `px-3`: a
 * transcript card inside it steps back out to the row's edges, so every card
 * (answers, work, workflow run) takes the changed-files card's width.
 *
 * A card inside an opened step (`data-chat-reveal-body`) or a group's live
 * steps keeps that step's left indent, so it lines up with the steps beside
 * it, and still reaches the row's right edge. The step body can sit inside
 * the row (an opened tool or agent step) or around it (a step group that
 * wraps message rows), so the reset matches both.
 */
export const TRANSCRIPT_ROW_CARD_BLEED_CLASS = [
  // Even a one-line example gets the whole column. Only top-level fences
  // reach the edges, so a quoted example stays within its own block.
  '[&[data-role=assistant]>:has(.markdown-code-copy-host,.canopy-markdown-table)]:w-full',
  '[&[data-role=assistant]_.canopy-transcript-prose>.markdown-code-copy-host]:-mx-3',
  '[&_[data-transcript-card]]:-mx-3',
  '[&_[data-chat-reveal-body]_[data-transcript-card]]:ml-0',
  '[&_[data-testid=chat-tool-step-live]_[data-transcript-card]]:ml-0',
  '[[data-chat-reveal-body]_&_[data-transcript-card]]:ml-0',
  '[[data-testid=chat-tool-step-live]_&_[data-transcript-card]]:ml-0',
].join(' ');
