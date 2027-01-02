import { onElectronDaemonLeaseActive } from '../canopy-runtime/electron-daemon-access';
import { confirmInstalledDeviceMcpServerAbsent } from '../ipc/mcp-servers';
import { readPreferencesFile } from '../lib/preferences-store';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { installedItemService } from './installed-item-service';

type ReportFailure = (error: unknown) => void;

async function finishInterruptedMcpUninstalls(
  report: ReportFailure,
): Promise<void> {
  const { pendingInstalledItemUninstalls = [] } = await readPreferencesFile();
  for (const { target, context } of pendingInstalledItemUninstalls) {
    if (target.kind !== 'mcp-server') continue;
    try {
      if (!(await confirmInstalledDeviceMcpServerAbsent(target.serverId)))
        continue;
      const { errors } = await installedItemService.uninstall({
        target,
        ...(context !== undefined && { context }),
      });
      for (const { message } of errors) report(new Error(message));
    } catch (error) {
      report(error);
    }
  }
}

export function followInterruptedMcpUninstalls(
  report: ReportFailure,
): () => void {
  const reported = new Set<string>();
  const reportOnce: ReportFailure = (error) => {
    const message = error instanceof Error ? error.message : String(error);
    if (reported.has(message)) return;
    reported.add(message);
    report(error);
  };
  let last = Promise.resolve();
  let queued = false;
  const run = (): void => {
    if (queued) return;
    queued = true;
    last = last
      .then(() => {
        queued = false;
        return finishInterruptedMcpUninstalls(reportOnce);
      })
      .catch(reportOnce);
  };
  const stops = [
    onElectronDaemonLeaseActive(run),
    getWorkspaceContextService().subscribe(run),
  ];
  run();
  return () => {
    for (const stop of stops) stop();
  };
}
