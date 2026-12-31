export const MIN_TERMINAL_RESIZE_WIDTH_PX = 160;
export const MIN_TERMINAL_RESIZE_HEIGHT_PX = 72;
export const MIN_TERMINAL_RESIZE_COLS = 20;
export const MIN_TERMINAL_RESIZE_ROWS = 4;

export interface TerminalResizeCandidate {
  hostWidthPx: number;
  hostHeightPx: number;
  cols: number;
  rows: number;
}

function isFinitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

export function isUsableTerminalResizeCandidate(
  candidate: TerminalResizeCandidate,
): boolean {
  return (
    isFinitePositive(candidate.hostWidthPx) &&
    isFinitePositive(candidate.hostHeightPx) &&
    Number.isInteger(candidate.cols) &&
    Number.isInteger(candidate.rows) &&
    candidate.hostWidthPx >= MIN_TERMINAL_RESIZE_WIDTH_PX &&
    candidate.hostHeightPx >= MIN_TERMINAL_RESIZE_HEIGHT_PX &&
    candidate.cols >= MIN_TERMINAL_RESIZE_COLS &&
    candidate.rows >= MIN_TERMINAL_RESIZE_ROWS
  );
}

export interface TerminalFitProposer {
  proposeDimensions(): { cols: number; rows: number } | undefined;
}

export interface TerminalFitHost {
  readonly isConnected: boolean;
  getBoundingClientRect(): { width: number; height: number };
}

export function proposeUsableTerminalSize(
  fit: TerminalFitProposer,
  host: TerminalFitHost | null | undefined,
): { cols: number; rows: number } | null {
  if (!host?.isConnected) return null;
  let proposed: { cols: number; rows: number } | undefined;
  try {
    proposed = fit.proposeDimensions();
  } catch {
    return null;
  }
  if (proposed === undefined) return null;
  const rect = host.getBoundingClientRect();
  if (
    !isUsableTerminalResizeCandidate({
      hostWidthPx: rect.width,
      hostHeightPx: rect.height,
      cols: proposed.cols,
      rows: proposed.rows,
    })
  )
    return null;
  return { cols: proposed.cols, rows: proposed.rows };
}
