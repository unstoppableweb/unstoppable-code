import type { JSX } from 'react';
import type { Box } from '../../panels/grid';
import type { PanelDropEdge } from '../../panels/registry-types';

interface Props {
  box: Box;
  edge: PanelDropEdge;
  testId: string;
}

export function PanelDropPreview({ box, edge, testId }: Props): JSX.Element {
  return (
    <div
      className="canopy-panel-tab-split"
      aria-hidden="true"
      data-testid={testId}
      data-edge={edge}
      style={box}
    />
  );
}
