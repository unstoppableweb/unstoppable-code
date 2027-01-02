import { openDaemonExitRecord, type DaemonExitRecord } from './exit-record';

declare const __CANOPY_DAEMON_EXIT_RECORD__: DaemonExitRecord | undefined;

export const processExitRecord =
  typeof __CANOPY_DAEMON_EXIT_RECORD__ === 'undefined'
    ? openDaemonExitRecord(process.argv.slice(2), process)
    : __CANOPY_DAEMON_EXIT_RECORD__;
