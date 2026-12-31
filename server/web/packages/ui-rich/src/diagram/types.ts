import type { ReactNode } from 'react';

export interface DiagramCanvasNode {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly content: ReactNode;
  readonly selected?: boolean;
  readonly ariaLabel?: string;
  readonly testId?: string;
  readonly className?: string;
}

export interface DiagramCanvasEdge {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly dashed?: boolean;
  readonly label?: string;
  readonly className?: string;
}

export interface DiagramCanvasViewportSize {
  readonly width: number;
  readonly height: number;
}

export interface DiagramCanvasProps {
  readonly nodes: readonly DiagramCanvasNode[];
  readonly edges: readonly DiagramCanvasEdge[];
  readonly ariaLabel: string;
  readonly minZoom?: number;
  readonly fitViewKey?: string | number;
  readonly onNodeClick?: (id: string) => void;
  readonly onNodeDoubleClick?: (id: string) => void;
  readonly onPaneClick?: () => void;
  readonly onViewportSize?: (size: DiagramCanvasViewportSize) => void;
  readonly testId?: string;
}
