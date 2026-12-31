import type { JSX } from 'react';

export interface PlanProvenanceProps {
  readonly source: string | undefined;
  readonly sourceFilePath: string | undefined;
}

export function hasPlanProvenance(
  source: string | undefined,
  sourceFilePath: string | undefined,
): boolean {
  return source === 'imported' && (sourceFilePath ?? '').trim().length > 0;
}

export function PlanProvenance({
  source,
  sourceFilePath,
}: PlanProvenanceProps): JSX.Element | null {
  if (!hasPlanProvenance(source, sourceFilePath)) return null;
  return (
    <span
      data-testid="plan-provenance"
      title={sourceFilePath}
      className="min-w-0 truncate"
    >
      {`Imported · ${sourceFilePath ?? ''}`}
    </span>
  );
}
