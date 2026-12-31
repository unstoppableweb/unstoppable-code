import type { AgentProviderType } from '@canopy/desktop-shared/types';
import { hasRenderableRichTranscript } from './pipelineExecutionDetail';
import { parseAgentTranscriptLines } from './transcript-parser';

const FIRST_PROBE_LINES = 64;
const PROBE_GROWTH = 4;

export function hasRenderableTranscriptPrefix(
  lines: readonly string[],
  provider: AgentProviderType | undefined,
): boolean {
  let end = Math.min(lines.length, FIRST_PROBE_LINES);
  while (end > 0) {
    const parsed = parseAgentTranscriptLines(lines.slice(0, end), provider);
    if (hasRenderableRichTranscript(parsed.displayMessages)) {
      return true;
    }
    if (end >= lines.length) {
      return false;
    }
    end = Math.min(lines.length, end * PROBE_GROWTH);
  }
  return false;
}

export interface TranscriptProbeMark {
  length: number;
  lastLine: string | undefined;
}

export function markTranscriptProbe(
  lines: readonly string[],
): TranscriptProbeMark {
  return { length: lines.length, lastLine: lines[lines.length - 1] };
}

export function transcriptChangedSinceProbe(
  mark: TranscriptProbeMark | null,
  lines: readonly string[],
): boolean {
  return (
    mark === null ||
    mark.length !== lines.length ||
    mark.lastLine !== lines[lines.length - 1]
  );
}
