import { recordCodeGraphReadDiagnostic } from '../lib/code-graph-telemetry';

export const codeGraphReadRecorders = {
  recordReadDiagnostic: (
    input: Parameters<typeof recordCodeGraphReadDiagnostic>[0],
  ): void => recordCodeGraphReadDiagnostic(input),
};
