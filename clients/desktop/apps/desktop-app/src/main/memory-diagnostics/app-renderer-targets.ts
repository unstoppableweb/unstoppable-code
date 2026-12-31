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
  // Advisor's one page moves between its pop-out and the floating panel.
  // Its blank shell, browser/preview pages and remote bridges are not app pages.
  if (advisor && !advisor.isDestroyed() && !advisor.webContents.isDestroyed()) {
    targets.push({
      label: 'app-advisor',
      webContents: advisor.webContents,
    });
  }
  return targets;
}
