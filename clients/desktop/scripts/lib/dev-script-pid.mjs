const MAX_PROCESS_ID = 2147483647;

export function isProcessId(pid) {
  return Number.isSafeInteger(pid) && pid >= 2 && pid <= MAX_PROCESS_ID;
}

export function isSignalablePid(pid, selfPid = process.pid) {
  return isProcessId(pid) && pid !== selfPid;
}

export function isProcessTableId(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_PROCESS_ID;
}
