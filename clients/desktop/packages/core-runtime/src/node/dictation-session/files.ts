export type AsrModelSize = 'tiny' | 'small' | 'medium';

export interface AsrModelFiles {
  readonly root: string;
  readonly model: AsrModelSize;
}

export const ASR_SAMPLE_RATE = 16_000;
