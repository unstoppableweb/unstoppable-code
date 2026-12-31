import {
  LiveShareRangeReadResultSchema,
  type LiveShareRangeReadResult,
} from '@canopy/protocol/canopy-core';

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
