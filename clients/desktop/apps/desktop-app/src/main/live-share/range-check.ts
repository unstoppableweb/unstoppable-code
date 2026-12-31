import {
  LiveShareRangeReadResultSchema,
  type LiveShareRangeReadResult,
} from '@canopy/protocol/canopy-core';

/*
 * A range read's secret check on the owner's computer (CAN-10565). Core
 * returns the chunk with a margin either side (`window`); the whole window
 * is checked for recorded agent secrets, so a viewer can't split one across
 * two ranges of its choosing, and the window is removed before the result
 * leaves. The chunk itself is checked again with everything a viewer is
 * sent (`secretSafe` on the host transport).
 */

export async function secretCheckedRange(
  value: unknown,
  checkBytes: (base64: string) => Promise<void>,
): Promise<LiveShareRangeReadResult> {
  const { window, ...result } = LiveShareRangeReadResultSchema.parse(value);
  if (window === undefined)
    throw new Error('A range read came without its checked window.');
  await checkBytes(window.content);
  return result;
}
