import type { WebContents } from 'electron';
import type { MemoryDiagnosticsRendererTarget } from './index';

export interface RendererTargetSurface {
  isDestroyed(): boolean;
  readonly webContents: WebContents;
}

export function collectMemoryDiagnosticsRendererTargets(
  main: RendererTargetSurface | null | undefined,
  advisor: RendererTargetSurface | null | undefined,
): readonly MemoryDiagnosticsRendererTarget[] {
  const targets: MemoryDiagnosticsRendererTarget[] = [];
  if (main && !main.isDestroyed() && !main.webContents.isDestroyed()) {
    targets.push({ label: 'main', webContents: main.webContents });
  }
  if (advisor && !advisor.isDestroyed() && !advisor.webContents.isDestroyed()) {
    targets.push({
      label: 'app-advisor',
      webContents: advisor.webContents,
    });
  }
  return targets;
}
