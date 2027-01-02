import type { BrowserRectangle } from '@canopy/desktop-shared/types';

export interface PageAreaReport {
  readonly viewport: { readonly width: number; readonly height: number };
  readonly bounds: BrowserRectangle;
  readonly at: number;
}

const REPORTS_KEPT = 8;
const SLOPE_BASELINE_PX = 24;
const ACTIVE_RESIZE_MS = 400;

const EDGES = ['left', 'right', 'top', 'bottom'] as const;
type Edge = (typeof EDGES)[number];

const EDGE_AXIS: Record<Edge, 'width' | 'height'> = {
  left: 'width',
  right: 'width',
  top: 'height',
  bottom: 'height',
};

function edgeOf(report: PageAreaReport, edge: Edge): number {
  const { x, y, width, height } = report.bounds;
  if (edge === 'left') return x;
  if (edge === 'right') return x + width;
  if (edge === 'top') return y;
  return y + height;
}

function plausibleSlope(slope: number): boolean {
  return Number.isFinite(slope) && slope >= -0.01 && slope <= 1.01;
}

export class PageAreaFollower {
  private reports: PageAreaReport[] = [];
  private slopes = new Map<Edge, number>();

  record(report: PageAreaReport): void {
    const latest = this.reports[this.reports.length - 1];
    if (latest && report.at - latest.at > ACTIVE_RESIZE_MS) {
      this.reports = [latest];
    }
    if (
      latest &&
      latest.viewport.width === report.viewport.width &&
      latest.viewport.height === report.viewport.height
    ) {
      if (EDGES.some((edge) => edgeOf(latest, edge) !== edgeOf(report, edge))) {
        this.reports = [];
      } else {
        this.reports.pop();
      }
      this.reports.push(report);
      return;
    }
    this.reports.push(report);
    if (this.reports.length > REPORTS_KEPT) this.reports.shift();
    this.measure();
  }

  forget(): void {
    this.reports = [];
    this.slopes.clear();
  }

  predict(viewport: {
    width: number;
    height: number;
  }): BrowserRectangle | null {
    const latest = this.reports[this.reports.length - 1];
    if (!latest) return null;
    const at = (edge: Edge): number => {
      const axis = EDGE_AXIS[edge];
      const from = latest.viewport[axis];
      const position = edgeOf(latest, edge);
      if (viewport[axis] === from || from <= 0) return position;
      const slope =
        this.slopes.get(edge) ?? Math.min(1, Math.max(0, position / from));
      return position + slope * (viewport[axis] - from);
    };
    const left = Math.round(at('left'));
    const top = Math.round(at('top'));
    const predicted = {
      x: left,
      y: top,
      width: Math.round(at('right')) - left,
      height: Math.round(at('bottom')) - top,
    };
    if (predicted.width < 1 || predicted.height < 1) return null;
    return predicted;
  }

  private measure(): void {
    const latest = this.reports[this.reports.length - 1];
    if (!latest) return;
    for (const axis of ['width', 'height'] as const) {
      const size = latest.viewport[axis];
      let base: PageAreaReport | null = null;
      let previous: PageAreaReport | null = null;
      for (let index = this.reports.length - 2; index >= 0; index -= 1) {
        const candidate = this.reports[index];
        if (!candidate || candidate.viewport[axis] === size) continue;
        previous ??= candidate;
        if (Math.abs(candidate.viewport[axis] - size) >= SLOPE_BASELINE_PX) {
          base = candidate;
          break;
        }
      }
      const edges = EDGES.filter((edge) => EDGE_AXIS[edge] === axis);
      const slopeFrom = (from: PageAreaReport, edge: Edge): number =>
        (edgeOf(latest, edge) - edgeOf(from, edge)) /
        (size - from.viewport[axis]);
      if (
        previous !== null &&
        edges.some((edge) => !plausibleSlope(slopeFrom(previous, edge)))
      ) {
        this.reports = [latest];
        this.slopes.clear();
        return;
      }
      if (base === null) continue;
      for (const edge of edges) {
        const slope = slopeFrom(base, edge);
        if (plausibleSlope(slope)) this.slopes.set(edge, slope);
        else this.slopes.delete(edge);
      }
    }
  }
}
