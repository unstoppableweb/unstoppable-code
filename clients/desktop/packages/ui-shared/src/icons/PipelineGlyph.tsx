import type { JSX } from 'react';
import { TriggerIcon } from './AppIcons';

export interface PipelineGlyphProps {
  readonly icon: string | undefined;
}

export function PipelineGlyph({ icon }: PipelineGlyphProps): JSX.Element {
  return icon ? (
    <span className="shrink-0 text-m">{icon}</span>
  ) : (
    <TriggerIcon size="sm" className="shrink-0 fg-secondary" />
  );
}
