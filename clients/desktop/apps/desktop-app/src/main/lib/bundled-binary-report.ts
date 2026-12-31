import path from 'node:path';
import { getCanopyRuntimeMode } from '@canopy/execution-engine/canopy-paths';
import { listMissingDesktopBundledBinaries } from '../pipelines/config-paths';
import { logMainProcessWarn } from './main-process-logging';

function getMissingBinaryHint(expectedPath: string): string {
  if (getCanopyRuntimeMode() !== 'dev') {
    return 'Reinstall the app to restore its bundled tools.';
  }
  const target = path.basename(path.dirname(expectedPath));
  return `Run \`node scripts/stage-host-binaries.mjs\`, then \`node scripts/verify-staged-binaries.mjs --target ${target}\`.`;
}

export function warnAboutMissingBundledBinaries(): void {
  for (const missing of listMissingDesktopBundledBinaries()) {
    logMainProcessWarn(`Bundled ${missing.member} binary is missing.`, {
      member: missing.member,
      expectedPath: missing.path,
      hint: getMissingBinaryHint(missing.path),
    });
  }
}

export function scheduleMissingBundledBinaryReport(
  startupSettled: Promise<unknown>,
): void {
  const report = (): void => {
    setImmediate(warnAboutMissingBundledBinaries);
  };
  void startupSettled.then(report, report);
}
