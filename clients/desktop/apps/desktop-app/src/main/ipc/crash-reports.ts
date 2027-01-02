import {
  IPC_CHANNELS,
  type CrashReportDecideResult,
  type PendingCrashReports,
} from '@canopy/desktop-shared/types';
import { getCrashReports } from '../crash-reports';
import { registerIpcHandler } from './register';

const MAX_DECIDE_IDS = 5;

function isDecideIds(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_DECIDE_IDS &&
    value.every((id) => typeof id === 'string' && id.length <= 64)
  );
}

export function registerCrashReportHandlers(): void {
  registerIpcHandler<[], PendingCrashReports>(
    IPC_CHANNELS.crashReportsPending,
    () => getCrashReports().pending(),
  );
  registerIpcHandler<[unknown, unknown], CrashReportDecideResult>(
    IPC_CHANNELS.crashReportsDecide,
    (_event, ids, choice) => {
      if (!isDecideIds(ids) || (choice !== 'send' && choice !== 'decline'))
        return {
          ok: false,
          reason: 'not-found',
          message: 'This crash report is no longer available.',
        };
      return getCrashReports().decide(ids, choice);
    },
  );
}
