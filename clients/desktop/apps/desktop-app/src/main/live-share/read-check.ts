import {
  LiveShareHostFileReadResultSchema,
  type WorkerFilesystemFileReadResult,
} from '@canopy/protocol/canopy-core';

type RangedFileRead = WorkerFilesystemFileReadResult & {
  readonly hiddenRanges?: string;
};

export function patternCheckedRead(value: unknown): RangedFileRead {
  const { hiddenRanges, ...result } =
    LiveShareHostFileReadResultSchema.parse(value);
  if (result.encoding !== 'utf8') return result;
  if (hiddenRanges === undefined) throw new Error('Unreadable hidden ranges.');
  if (hiddenRanges === '[]') return result;
  const checked: RangedFileRead = { ...result, hiddenRanges };
  delete checked.sha256;
  return checked;
}
