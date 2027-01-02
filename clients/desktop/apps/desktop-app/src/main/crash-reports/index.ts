import { join } from 'node:path';
import { app } from 'electron';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { readMinidumpProcessType } from '@canopy/desktop-instrumentation/node';
import { listOwnCrashDumps } from '../feedback/feedback-bundle';
import { submitCrashReport } from '../feedback/feedback-submit';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { crashReportUploadsAvailable } from '../local-only/hosted-features';
import {
  CRASH_REPORT_DECISIONS_FILE,
  createCrashReports,
  type CrashReports,
  type MainCrashDump,
} from './crash-reports';

const MAIN_PROCESS_TYPE = 'browser';

const processTypes = new Map<string, { stamp: string; main: boolean }>();

async function listMainCrashDumps(): Promise<MainCrashDump[]> {
  const main: MainCrashDump[] = [];
  const listed = new Set<string>();
  for (const dump of await listOwnCrashDumps()) {
    listed.add(dump.filePath);
    const stamp = `${dump.sizeBytes}:${dump.modifiedAt.getTime()}`;
    let cached = processTypes.get(dump.filePath);
    if (cached?.stamp !== stamp) {
      cached = {
        stamp,
        main:
          (await readMinidumpProcessType(dump.filePath)) === MAIN_PROCESS_TYPE,
      };
      processTypes.set(dump.filePath, cached);
    }
    if (cached.main)
      main.push({ name: dump.name, modifiedAt: dump.modifiedAt });
  }
  for (const filePath of processTypes.keys())
    if (!listed.has(filePath)) processTypes.delete(filePath);
  return main;
}

const crashReports: CrashReports = createCrashReports({
  localOnly: () => !crashReportUploadsAvailable(),
  decisionsPath: () =>
    join(app.getPath('crashDumps'), CRASH_REPORT_DECISIONS_FILE),
  listMainCrashDumps,
  send: async (dumps) => {
    const { response, sentDumpNames, tooLargeDumpNames } =
      await submitCrashReport(
        dumps.map((dump) => dump.name),
        {
          appVersion: app.getVersion(),
          platform: hostPlatformOperatingSystem(),
        },
      );
    return {
      attached: response?.diagnosticsStatus === 'attached',
      sent: sentDumpNames,
      tooLarge: tooLargeDumpNames,
      ...(response?.referenceId ? { referenceId: response.referenceId } : {}),
    };
  },
  warn: logMainProcessWarn,
});

export function getCrashReports(): CrashReports {
  return crashReports;
}
